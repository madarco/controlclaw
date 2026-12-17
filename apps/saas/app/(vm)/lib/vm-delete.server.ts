import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { brain } from "@/lib/db/schema/brain";
import { emit } from "@/lib/events";
import { queuePhoneForget } from "@/app/(phone)/lib/phone.server";
import { queueAgentMailForget } from "@/app/(agentmail)/lib/agentmail.server";
import { queueConnectorForget } from "@/app/(integrations)/lib/connectors.server";
import { queueMcpServerForget } from "@/app/(integrations)/lib/mcp-servers.server";
import { queueWebSearchForget } from "@/app/(web-search)/lib/web-search.server";
import { queueGoogleForget } from "@/app/(google)/lib/google.server";
import { queueBrainForget } from "@/app/(brain)/lib/brain-connections.server";
import { queueTeamChatForget } from "@/app/(mitm)/lib/team-chat.server";
import { teardownAgentVm } from "./vm-teardown";
import { snapshotBeforeDelete } from "./snapshot-hooks";
import { teardownOrgMitmBoxIfIdle } from "./provisioning";
import { agentTailscale } from "@/lib/db/schema/tailscale";
import { isSelfHosted } from "@/lib/runtime-env";

type VmRow = typeof vm.$inferSelect;

/**
 * Deleting an agent, the way the console's Destroy does it (`vm.deleteVm`): the firewall is told to forget
 * the agent (its inbox credential, phone, connector token, MCP servers, web search, Google, brain, team
 * chat), then the box is taken apart by `teardownAgentVm`, which takes the org's firewall with the last
 * agent. The system admin panel (Destroy, Ban, Delete organization) calls the same function.
 *
 * `discardAgentMail`: the firewall goes with the last agent even when the organization keeps an AgentMail
 * or phone account on it (a ban, a deleted organization). `snapshot: false` skips the operators'
 * pre-delete snapshot hook, which would finish the delete later in Inngest.
 */
export async function deleteAgentBox(
  row: VmRow,
  actorUserId: string | null,
  opts: { keepFirewall?: boolean; discardAgentMail?: boolean; snapshot?: boolean } = {},
): Promise<{ pendingSnapshotId?: string }> {
  // Keep the inbox, but revoke its old agent credential before deleting the box.
  await queueAgentMailForget(row);
  await queuePhoneForget(row);

  await db.update(vm).set({ status: "deleting" }).where(eq(vm.id, row.id));

  // Remote access with Tailscale (a self-hosted console): the machine it made for this box goes
  // from the owner's tailnet list too. Nothing in the cloud (never self-hosted); never throws.
  if (isSelfHosted()) {
    const ts = await db.query.agentTailscale.findFirst({ where: eq(agentTailscale.vmId, row.id), columns: { viaRemoteAccess: true, tailnetName: true } });
    if (ts?.viaRemoteAccess) {
      const { forgetTailnetMachine } = await import("@/app/(tailscale)/lib/remote-access.server");
      await forgetTailnetMachine(row.organizationId, ts.tailnetName, row.role === "mitm" ? "firewall" : "agent");
    }
  }

  // Have the firewall revoke this agent's OpenConnector runtime token before the box goes.
  // Queued first: the row is about to be deleted, and `queueConnectorForget` needs it.
  try {
    await queueConnectorForget(row);
  } catch (error) {
    console.error("connector token revocation could not be queued for vm", row.id, error);
  }
  // And off every MCP server's list on the firewall.
  try {
    await queueMcpServerForget(row);
  } catch (error) {
    console.error("MCP server removal could not be queued for vm", row.id, error);
  }

  // And drop it from the firewall's web search store, for the same reason: a box it still holds
  // is pushed to on every later change and reported as failed for good.
  try {
    await queueWebSearchForget(row);
  } catch (error) {
    console.error("web search forget could not be queued for vm", row.id, error);
  }

  // And from the Google account store. This one also takes a credential off the proxy: an entry
  // left behind would keep swapping a real Google access token for a placeholder nobody holds.
  try {
    await queueGoogleForget(row);
  } catch (error) {
    console.error("google forget could not be queued for vm", row.id, error);
  }

  // And off the organization's brain: the firewall takes it out of the brain's gate and revokes its
  // token. Its own reconcile would notice the agent gone anyway; this makes it immediate.
  try {
    await queueBrainForget(row);
  } catch (error) {
    console.error("brain disconnect could not be queued for vm", row.id, error);
  }

  // And out of Team chat: the firewall revokes its bot. Its own reconcile would catch this too.
  try {
    await queueTeamChatForget(row);
  } catch (error) {
    console.error("team chat forget could not be queued for vm", row.id, error);
  }

  // Operators can ask for a snapshot of every box before it goes (off by default — see
  // `snapshot-hooks.ts`). A provider locks the server while it images it, so when that hook fires
  // the rest of the teardown has to wait for the image: it finishes in Inngest, not here.
  if (opts.snapshot !== false) {
    const snapshot = await snapshotBeforeDelete(row, actorUserId, { keepFirewall: opts.keepFirewall });
    if (snapshot) return { pendingSnapshotId: snapshot.id };
  }

  try {
    await teardownAgentVm(row, actorUserId, { keepFirewall: opts.keepFirewall, discardAgentMail: opts.discardAgentMail });
    return {};
  } catch (error) {
    await db.update(vm).set({ status: "error", errorMessage: "Failed to delete" }).where(eq(vm.id, row.id));
    throw new Error("Failed to delete VM", { cause: error });
  }
}

export type BoxTeardownResult = {
  deleted: { id: string; name: string; role: string }[];
  failed: { id: string; name: string; role: string; reason: string }[];
};

/**
 * Delete every server an organization has: its brain (no final backup), every agent, and the firewall
 * with the last one, even when it keeps an AgentMail or phone account. For a ban and a deleted
 * organization. The rows of what was deleted go; nothing else of the organization is touched.
 *
 * A box that will not delete is reported in `failed` and left as it is (`error`), so the call can be made
 * again.
 */
export async function deleteAllOrgBoxes(organizationId: string, actorUserId: string | null): Promise<BoxTeardownResult> {
  const result: BoxTeardownResult = { deleted: [], failed: [] };
  const fail = (box: { id: string; name: string | null; role: string }, error: unknown) => {
    console.error("[teardown] a box would not delete", { organizationId, vmId: box.id, error });
    result.failed.push({ id: box.id, name: box.name ?? box.id, role: box.role, reason: error instanceof Error && "message" in error ? error.message : "it failed" });
  };

  // The brain first: while it exists the firewall is not idle and would stay.
  const brainRow = await db.query.brain.findFirst({ where: eq(brain.organizationId, organizationId) });
  if (brainRow) {
    const { runDeleteBrain } = await import("@/app/(brain)/lib/brain.server");
    const box = brainRow.vmId ? await db.query.vm.findFirst({ where: eq(vm.id, brainRow.vmId), columns: { id: true, name: true, role: true } }) : null;
    try {
      await runDeleteBrain(organizationId, { userId: actorUserId ?? "system", memberRole: "owner" }, { confirmName: brainRow.name, withoutBackup: true });
      if (box) result.deleted.push({ id: box.id, name: box.name ?? box.id, role: box.role });
    } catch (error) {
      fail(box ?? { id: brainRow.id, name: brainRow.name, role: "gbrain" }, error);
    }
  }

  // Also one already `deleting`: a delete that died half way leaves it so, and this is the retry.
  const agents = await db.query.vm.findMany({ where: and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")) });
  const firewall = await db.query.vm.findFirst({ where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm")), columns: { id: true, name: true, role: true } });
  for (const agent of agents) {
    try {
      await deleteAgentBox(agent, actorUserId, { discardAgentMail: true, snapshot: false });
      result.deleted.push({ id: agent.id, name: agent.name ?? agent.id, role: agent.role });
    } catch (error) {
      fail(agent, error);
    }
  }

  // The firewall went with the last agent. With no agent at all (or one that would not delete, which
  // keeps it), it is tried here.
  if (firewall) {
    const still = await db.query.vm.findFirst({ where: eq(vm.id, firewall.id), columns: { id: true, status: true } });
    if (still) {
      try {
        const gone = await teardownOrgMitmBoxIfIdle(organizationId, { discardAgentMail: true });
        if (gone) {
          await emit({ type: "vm.delete", organizationId, actorUserId, payload: { vmId: gone.vmId, name: gone.name, role: "mitm", reason: "all boxes deleted from the admin panel" } });
        }
      } catch (error) {
        console.error("[teardown] firewall teardown failed", { organizationId, error });
      }
    }
    const left = await db.query.vm.findFirst({ where: eq(vm.id, firewall.id), columns: { id: true } });
    if (left) fail(firewall, new Error("the firewall is still there"));
    else result.deleted.push({ id: firewall.id, name: firewall.name ?? firewall.id, role: "mitm" });
  }

  // Anything else with a server (a box in an odd role) is reported, never left silently.
  const rest = await db.query.vm.findMany({ where: and(eq(vm.organizationId, organizationId), inArray(vm.role, ["openclaw", "gbrain", "mitm"])), columns: { id: true, name: true, role: true } });
  for (const box of rest) if (!result.failed.some((f) => f.id === box.id)) fail(box, new Error("still there after the teardown"));
  return result;
}
