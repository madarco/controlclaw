import "server-only";
import { ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { busyReason } from "@/app/(vm)/lib/resize.server";
import { getVmStorage, growVmStorage, VmAgentHttpError } from "@/app/(vm)/lib/vm-command";
import { growChoices, parseStorageInfo, type AgentStorageView, type StorageInfo } from "./storage";
import type { GrowStorageInput } from "./storage.schema";

/**
 * Making an agent's own storage larger (docs/features/disk-encryption.md).
 *
 * The console holds nothing here. The sizes are read from the agent each time, the agent's box
 * decides how large the storage may get, and the grow itself is one call to the agent with the
 * console's own key. What this file adds is who may ask (an owner or admin), when not to (another
 * operation is using the disk), and the Activity line.
 *
 * No confirmation code, like a server resize: a grow changes no key, no channel and no software,
 * and does not go through the firewall, so a firewall that is down does not block it.
 */

type Actor = { userId: string; memberRole: string };
type VmRow = typeof vm.$inferSelect;

const canManage = (role: string) => hasPermission(role as MemberRole, "manageAgents");

/** The agent, in the caller's organization. Never a firewall or a brain: theirs stay as built. */
async function loadAgent(organizationId: string, vmId: string): Promise<VmRow> {
  const row = await db.query.vm.findFirst({ where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  return row;
}

/** Whether the agent's software answers `/storage`. It says so itself (`software.features`). */
const canGrow = (agent: VmRow) => !!agent.software?.features?.includes("storage_grow");

/** The states that are known without asking the agent. */
function knownState(agent: VmRow): "none" | "off" | "locked" | "old" | null {
  if (agent.diskState === "none") return "none";
  if (agent.status !== "running") return "off";
  if (agent.diskState === "locked") return "locked";
  if (!canGrow(agent)) return "old";
  return null;
}

/** 409 with `code: "unsupported"`: the vm-agent is new enough and the box's helper is not. */
const unsupported = (err: unknown) => err instanceof VmAgentHttpError && err.status === 409 && (err.body as { code?: unknown } | null)?.code === "unsupported";
/**
 * 404: a vm-agent from before the route. Not 401: that is the agent refusing the console's key (a
 * clock that is off, a key that does not match), and "Update this agent" would send its owner to
 * an update that changes nothing. An agent is only asked once it has reported `storage_grow`, so an
 * older one does not get this far anyway.
 */
const tooOld = (err: unknown) => err instanceof VmAgentHttpError && err.status === 404;
const refusedKey = (err: unknown) => err instanceof VmAgentHttpError && err.status === 401;
const REFUSED_KEY = "The agent did not accept the request from ControlClaw. Try again in a moment; if it stays like this, contact support.";

function sized(base: { vmId: string; canManage: boolean }, info: StorageInfo, busy: string | null): AgentStorageView {
  // An interrupted grow is finished by asking for the current size again.
  const choices = info.pending ? [info.sizeGb] : growChoices(info.sizeGb, info.maxGb);
  return { ...base, state: choices.length ? "ok" : "no-room", sizeGb: info.sizeGb, maxGb: info.maxGb, usedBytes: info.usedBytes, diskBytes: info.diskBytes, choices, pending: info.pending, busy };
}

/** The dialog's view. Open to every member who can see the agent: sizes only. */
export async function runGetStorage(organizationId: string, actor: Actor, vmId: string): Promise<AgentStorageView> {
  const agent = await loadAgent(organizationId, vmId);
  const base = { vmId: agent.id, canManage: canManage(actor.memberRole) };
  const known = knownState(agent);
  if (known) return { ...base, state: known };
  try {
    const [raw, busy] = await Promise.all([getVmStorage(agent), busyReason(agent.id)]);
    const info = parseStorageInfo(raw);
    if (!info) return { ...base, state: "unreachable" };
    if (!info.present) return { ...base, state: "none" };
    if (!info.mounted) return { ...base, state: "locked" };
    return sized(base, info, busy);
  } catch (err) {
    return { ...base, state: unsupported(err) || tooOld(err) ? "old" : "unreachable" };
  }
}

const REFUSALS = {
  none: "This agent has no storage of its own that can be made larger.",
  off: "The agent is off. Turn it on first.",
  locked: "The agent’s disk is locked. Unlock it first.",
  old: "Update this agent to add storage.",
} as const;

/** Grows it and answers with the sizes afterwards. */
export async function runGrowStorage(organizationId: string, actor: Actor, input: GrowStorageInput): Promise<AgentStorageView> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can add storage." });
  const agent = await loadAgent(organizationId, input.vmId);
  const base = { vmId: agent.id, canManage: true };
  const known = knownState(agent);
  if (known) throw new ORPCError("PRECONDITION_FAILED", { message: REFUSALS[known] });
  // A backup or restore is writing inside the storage, an update is re-running the role that owns
  // it, a resize or a snapshot has the server off or locked at the provider.
  const busy = await busyReason(agent.id);
  if (busy) throw new ORPCError("PRECONDITION_FAILED", { message: busy });

  let before: StorageInfo | null;
  try {
    before = parseStorageInfo(await getVmStorage(agent));
  } catch (err) {
    if (unsupported(err) || tooOld(err)) throw new ORPCError("PRECONDITION_FAILED", { message: REFUSALS.old, cause: err });
    if (refusedKey(err)) throw new ORPCError("BAD_GATEWAY", { message: REFUSED_KEY, cause: err });
    throw new ORPCError("BAD_GATEWAY", { message: "The agent didn’t answer. Try again in a moment.", cause: err });
  }
  if (!before?.present) throw new ORPCError("PRECONDITION_FAILED", { message: REFUSALS.none });
  if (!before.mounted) throw new ORPCError("PRECONDITION_FAILED", { message: REFUSALS.locked });

  let after: StorageInfo | null;
  try {
    after = parseStorageInfo(await growVmStorage(agent, input.targetGb));
  } catch (err) {
    if (unsupported(err) || tooOld(err)) throw new ORPCError("PRECONDITION_FAILED", { message: REFUSALS.old, cause: err });
    if (refusedKey(err)) throw new ORPCError("BAD_GATEWAY", { message: REFUSED_KEY, cause: err });
    // No answer at all (the wait ran out, the connection dropped): the box may have grown it all
    // the same, so read once more before saying it failed, or the grow would have no Activity line.
    if (!(err instanceof VmAgentHttpError)) {
      const now = await getVmStorage(agent).then(parseStorageInfo, () => null);
      if (now?.present && now.mounted && now.sizeGb > before.sizeGb) {
        await emit({ type: "storage.grown", organizationId, actorUserId: actor.userId, payload: { vmId: agent.id, name: agent.name, fromGb: before.sizeGb, toGb: now.sizeGb } });
        return sized(base, now, null);
      }
    }
    if (err instanceof VmAgentHttpError) {
      const body = err.body as { error?: unknown; code?: unknown } | null;
      // The box's own reason ("No room: …", "The storage is already 40 GB."). It names sizes only.
      const reason = typeof body?.error === "string" && body.error.length <= 300 ? body.error : null;
      if (err.status === 409 && body?.code === "busy") throw new ORPCError("CONFLICT", { message: "The storage is already being made larger. Wait for it to finish.", cause: err });
      if ((err.status === 422 || err.status === 400) && reason) throw new ORPCError("PRECONDITION_FAILED", { message: reason, cause: err });
    }
    throw new ORPCError("BAD_GATEWAY", { message: "The storage could not be made larger. Nothing was lost; try again in a moment.", cause: err });
  }
  if (!after?.present) throw new ORPCError("BAD_GATEWAY", { message: "The agent didn’t confirm the new size. Open this again to see it." });

  // Who did it is recorded here: the agent only sees the console's key, not the person. Nothing
  // else is stored; the size is read from the agent whenever it is shown.
  // Finishing an interrupted grow has no size to grow from: the box already reports the new one.
  if (after.sizeGb > before.sizeGb) {
    await emit({ type: "storage.grown", organizationId, actorUserId: actor.userId, payload: { vmId: agent.id, name: agent.name, fromGb: before.sizeGb, toGb: after.sizeGb } });
  } else if (before.pending) {
    await emit({ type: "storage.grown", organizationId, actorUserId: actor.userId, payload: { vmId: agent.id, name: agent.name, toGb: after.sizeGb, finished: true } });
  }
  return sized(base, after, null);
}
