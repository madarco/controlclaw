import "server-only";
import { billing } from "@/lib/billing/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import { deleteFirewallWithRetry, deleteServer, deleteVolume } from "./hetzner";
import { findOrgMitmBox, queueFirewallCommand } from "@/app/(mitm)/lib/firewall-commands.server";
import { teardownOrgMitmBoxIfIdle } from "./provisioning";
import { releaseSshFirewallsFor } from "@/app/(ssh)/lib/ssh-access.server";

/**
 * Taking an agent box apart: the server, its egress firewall, the row, the billing count and — if it
 * was the org's last agent — the org's firewall box and private network.
 *
 * Lifted out of the `deleteVm` RPC handler unchanged, because there are now two callers. The normal
 * one is still the handler. The other is the pre-delete snapshot hook: a provider locks a server
 * while it images it, so with that hook on the delete has to wait for the image, which means waiting
 * in Inngest rather than in the request (`lib/inngest/snapshot.ts`).
 */

/** Set to true to create and attach a 10GB volume on server creation (mirrors the create path). */
const ENABLE_VOLUME_CREATION = false;

/**
 * Delete the box at the provider and everything the control plane keeps for it. The caller is
 * expected to have set `status = "deleting"` already. Throws if the provider refuses, leaving the row
 * behind for a retry.
 */
export async function teardownAgentVm(row: typeof vm.$inferSelect, actorUserId: string | null, opts: { keepFirewall?: boolean; discardAgentMail?: boolean; /** An adopted agent's firewall when it is itself being removed (`removeAdoptedFirewall`). */ firewallId?: string; /** A box in Docker whose host is gone for good: everything but the container (`removeDockerHost`). */ skipDocker?: boolean } = {}): Promise<void> {
  if (ENABLE_VOLUME_CREATION && row.hetznerVolumeId) {
    try {
      await deleteVolume(row.hetznerVolumeId);
    } catch (error) {
      console.error("Failed to delete volume:", error);
    }
  }

  if (row.hetznerServerId) {
    await deleteServer(row.hetznerServerId);
  }

  // A box in Docker (docs/plans/docker-provider.md): its container, by its labels. Throws like
  // deleteServer, leaving the row for a retry.
  if (row.provider === "docker" && !opts.skipDocker) {
    const { teardownDockerBox } = await import("./docker/docker-provision.server");
    await teardownDockerBox(row);
  }

  // An adopted agent: the firewall forgets it (its row in `local.db`, its WireGuard peer). The
  // machine itself is left as it is; `controlclaw disconnect` there removes the rest (byoc.md §10).
  if (row.provider === "adopted" && row.role === "openclaw") {
    const firewallId = opts.firewallId ?? (await findOrgMitmBox(row.organizationId))?.id;
    if (firewallId) {
      await queueFirewallCommand({ organizationId: row.organizationId, mitmVmId: firewallId, action: "agents.unpair", payload: { vmId: row.id }, requestedByUserId: actorUserId }).catch((error) =>
        console.error("[teardown] could not ask the firewall to forget an adopted agent", { vmId: row.id, error }),
      );
      // Its yes is forgotten too: reported again, it is asked about again (byoc.md §12).
      const { forgetPairedApproval } = await import("./adopt.server");
      await forgetPairedApproval(firewallId, row.id).catch((error) => console.error("[teardown] could not clear an adopted agent's approval", { vmId: row.id, error }));
    }
  }

  // The egress-lockdown firewall applied on /ready, so it does not orphan.
  if (row.hetznerFirewallId) {
    await deleteFirewallWithRetry(row.hetznerFirewallId);
  }

  // Any port-22 firewall a rescue grant opened. The grant row cascades with the box in a moment,
  // taking the id with it, so this has to happen while it is still readable — otherwise the rule
  // is orphaned at the provider with nothing left that knows about it.
  await releaseSshFirewallsFor(row.id);

  await db.delete(vm).where(eq(vm.id, row.id));
  // Re-sync per-agent billing down to the new agent count. Best-effort.
  await billing.syncAgentBilling(row.organizationId);

  // The org's mitm box exists only to serve its agents, so by default it goes with the last one and
  // an org with no agents pays for nothing. `keepFirewall` is the choice the destroy dialog offers:
  // the box keeps the channel tokens, the model keys and the CA, and the next agent reuses it
  // (`teardownOrgMitmBoxIfIdle`).
  try {
    const gone = await teardownOrgMitmBoxIfIdle(row.organizationId, { keep: opts.keepFirewall, discardAgentMail: opts.discardAgentMail, skipDocker: opts.skipDocker });
    if (gone) {
      await emit({
        type: "vm.delete",
        organizationId: row.organizationId,
        actorUserId,
        payload: { vmId: gone.vmId, name: gone.name, role: "mitm", reason: "last agent deleted" },
      });
    }
  } catch (error) {
    console.error("mitm box teardown failed", error);
  }
}
