import "server-only";
import { ProvisioningError } from "./provisioning-error";
import { and, eq, ne, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { confirmPairing } from "./disk-pairing.server";
import type { readLockedBox } from "./disk-unlock.server";
import { powerOffServer, powerOnServer } from "./hetzner";
import { adoptedAgentCall, AgentCallError } from "./agent-call.server";
import type { VmStopReason } from "@/lib/db/schema/vm";
import { clearStopReason, reasonBy, setStopReason } from "./stop-reason.server";
import { EGRESS_LOCK_FAILED } from "./docker/docker-box";

/**
 * Stop an agent's server (power it off at Hetzner). Owners and admins.
 *
 * An agent whose disk no other box can open would start again locked, so that is asked first
 * (`disk-pairing.ts`): the call is refused once with the warning, and done when it comes again with
 * `confirmUnpaired`.
 */
export async function runPauseVm(
  organizationId: string,
  actor: { userId: string; memberRole: string | null | undefined; /** Why, for the card (docs/features/stop-reasons.md); a person's stop when absent. */ stopReason?: VmStopReason },
  input: { id: string; confirmUnpaired?: boolean; confirmName?: string; note?: string },
  deps: { powerOff?: (serverId: number) => Promise<void>; /** Asks a box that never reported whether it is locked (`disk-pairing.server.ts`). */ probe?: typeof readLockedBox; /** A tool call: the box is not asked. */ noProbe?: boolean } = {},
) {
  if (!hasPermission((actor.memberRole ?? "") as MemberRole, "manageAgents")) {
    throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can manage agents" });
  }
  const existingVm = await db.query.vm.findFirst({ where: and(eq(vm.id, input.id), eq(vm.organizationId, organizationId)) });
  if (!existingVm) throw new ORPCError("NOT_FOUND", { message: "This agent no longer exists. Refresh the page." });
  // An adopted agent: OpenClaw stops, through its firewall; the machine stays on (byoc.md §10).
  if (existingVm.provider === "adopted") {
    if (existingVm.role !== "openclaw" || existingVm.status !== "running") throw new ORPCError("PRECONDITION_FAILED", { message: existingVm.role === "openclaw" ? "This agent is not running." : "Your firewall runs on your own machine: stop it there." });
    return pauseAdopted(existingVm, organizationId, actor.userId, actor.stopReason ?? (await reasonBy(actor.userId, "person", "server", input.note)));
  }
  // A box in Docker: `docker stop` on its host (docs/plans/docker-provider.md §3.4). No disk pairing: no LUKS there.
  if (existingVm.provider === "docker") return pauseDocker(existingVm, organizationId, actor.userId, actor.stopReason ?? (await reasonBy(actor.userId, "person", "server", input.note)));
  if (existingVm.hetznerServerId == null) throw new ORPCError("PRECONDITION_FAILED", { message: "This agent has no server yet. Wait until it is created, then try again." });
  await confirmPairing(existingVm, input.confirmUnpaired, input.confirmName, { probe: deps.probe, noProbe: deps.noProbe });
  // Before the power-off: a look at Hetzner in between must not read this stop as unexpected.
  const reason = actor.stopReason ?? (await reasonBy(actor.userId, "person", "server", input.note));
  await setStopReason(input.id, reason);
  try {
    await (deps.powerOff ?? powerOffServer)(existingVm.hetznerServerId);
    const [updated] = await db.update(vm).set({ status: "off" }).where(eq(vm.id, input.id)).returning();
    await emit({ type: "vm.paused", organizationId, actorUserId: actor.userId, payload: { vmId: input.id, reason: reason.kind, ...(input.confirmUnpaired ? { confirmedUnpaired: true } : {}) } });
    return powerResult(updated);
  } catch (error) {
    // Still running: no reason to show.
    await clearStopReason(input.id).catch(() => {});
    throw new Error("Failed to pause VM", { cause: error });
  }
}

async function pauseAdopted(row: typeof vm.$inferSelect, organizationId: string, actorUserId: string, reason: VmStopReason) {
  await setStopReason(row.id, reason);
  try {
    await adoptedAgentCall(row, "stop", 20_000);
  } catch (error) {
    await clearStopReason(row.id).catch(() => {});
    throw new ORPCError("BAD_GATEWAY", { message: error instanceof AgentCallError ? error.message : "The agent did not stop.", cause: error });
  }
  const [updated] = await db.update(vm).set({ status: "off" }).where(eq(vm.id, row.id)).returning();
  await emit({ type: "vm.paused", organizationId, actorUserId, payload: { vmId: row.id, reason: reason.kind } });
  return powerResult(updated);
}

export async function pauseDocker(row: typeof vm.$inferSelect, organizationId: string, actorUserId: string, reason: VmStopReason, opts: { anyStatus?: boolean } = {}) {
  // The firewall too (the system admin's Stop): its agents have no way out while it is stopped, and
  // Start brings it back (`runResumeDocker`). The system admin may stop one in any status it has
  // checked (`anyStatus`): a container in error may still run.
  if (row.status !== "running" && !opts.anyStatus) throw new ORPCError("PRECONDITION_FAILED", { message: "This agent is not running." });
  await setStopReason(row.id, reason);
  try {
    const { powerDockerBox } = await import("./docker/docker-provision.server");
    await powerDockerBox(row, "off");
  } catch (error) {
    await clearStopReason(row.id).catch(() => {});
    throw new ORPCError("BAD_GATEWAY", { message: error instanceof ProvisioningError ? error.message : "The agent did not stop.", cause: error });
  }
  // Off once the container is stopped, decided in the update: a delete that started meanwhile keeps
  // its `deleting`. The error goes with the admin's stop of one in error, and with a person's stop
  // that a failed egress lock marked in error while its `docker stop` ran (that lock's own message,
  // which the stop answers); another error written meanwhile keeps its reason.
  const [updated] = await db
    .update(vm)
    .set({
      status: "off",
      errorMessage: opts.anyStatus
        ? null
        : sql`case when ${vm.status} = 'running' or (${vm.status} = 'error' and ${vm.errorMessage} = ${EGRESS_LOCK_FAILED}) then null else ${vm.errorMessage} end`,
    })
    .where(and(eq(vm.id, row.id), ne(vm.status, "deleting")))
    .returning();
  if (!updated) {
    const now = await db.query.vm.findFirst({ where: eq(vm.id, row.id) });
    if (!now) throw new ORPCError("NOT_FOUND", { message: "This agent no longer exists. Refresh the page." });
    return powerResult(now);
  }
  await emit({ type: "vm.paused", organizationId, actorUserId, payload: { vmId: row.id, reason: reason.kind } });
  return powerResult(updated);
}

/** Start a box in Docker again (`docker start`) and record it running. */
export async function runResumeDocker(row: typeof vm.$inferSelect, actorUserId: string) {
  // `error` too: an agent stopped because its egress lock failed starts again.
  if (row.status !== "off" && row.status !== "error") throw new ORPCError("PRECONDITION_FAILED", { message: "This agent is not stopped." });
  // A first boot that ran out of time cannot finish with its egress locked: started again, it would
  // hang in its first boot for good.
  if (row.docker?.firstBootFailed) throw new ORPCError("PRECONDITION_FAILED", { message: "It never finished setting up, so it cannot be started. Delete it and create it again." });
  const { lockDockerEgress, powerDockerBox } = await import("./docker/docker-provision.server");
  // Locked first, while it is stopped (a disconnect works on a stopped container): it never starts
  // with a way out around the firewall. A lock that fails refuses the start.
  try {
    await lockDockerEgress(row);
  } catch (error) {
    throw new ORPCError("BAD_GATEWAY", { message: "Its only way out could not be locked to the firewall, so it was not started. Try again in a moment.", cause: error });
  }
  try {
    await powerDockerBox(row, "on");
  } catch (error) {
    throw new ORPCError("BAD_GATEWAY", { message: "The agent did not start.", cause: error });
  }
  const [updated] = await db.update(vm).set({ status: "running", stopReason: null }).where(eq(vm.id, row.id)).returning();
  await emit({ type: "vm.resumed", organizationId: row.organizationId, actorUserId, payload: { vmId: row.id } });
  return powerResult(updated);
}

/** Start an adopted agent's OpenClaw again, through its firewall, and record it running. */
export async function runResumeAdopted(row: { id: string; organizationId: string }, actorUserId: string) {
  try {
    await adoptedAgentCall(row, "start", 20_000);
  } catch (error) {
    throw new ORPCError("BAD_GATEWAY", { message: error instanceof AgentCallError ? error.message : "The agent did not start.", cause: error });
  }
  const [updated] = await db.update(vm).set({ status: "running", stopReason: null }).where(eq(vm.id, row.id)).returning();
  await emit({ type: "vm.resumed", organizationId: row.organizationId, actorUserId, payload: { vmId: row.id } });
  return powerResult(updated);
}

/**
 * Start a stopped server again (power it on at Hetzner) and record it running: the console's Resume, and
 * the system admin panel's Start. The caller checks who may, and whether the organization may run boxes.
 */
export async function runResumeVm(row: { id: string; organizationId: string; hetznerServerId: number }, actorUserId: string, payload: Record<string, unknown> = {}) {
  try {
    await powerOnServer(row.hetznerServerId);
    const [updated] = await db.update(vm).set({ status: "running", stopReason: null }).where(eq(vm.id, row.id)).returning();
    await emit({ type: "vm.resumed", organizationId: row.organizationId, actorUserId, payload: { vmId: row.id, ...payload } });
    return powerResult(updated);
  } catch (error) {
    throw new Error("Failed to resume VM", { cause: error });
  }
}

/**
 * What a stop or a start answers: the box's id and status, never its row. The row carries the SaaS
 * private key, and these answers reach the browser and every MCP client (`agents_pause`,
 * `agents_resume`).
 */
function powerResult(row: { id: string; status: string } | undefined): { id: string; status: string } | null {
  return row ? { id: row.id, status: row.status } : null;
}
