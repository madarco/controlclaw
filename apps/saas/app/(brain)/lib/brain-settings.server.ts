import "server-only";
import { ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { brain, brainConnection } from "@/lib/db/schema/brain";
import { vm } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { setVmBrainCapture, setVmBrainModel, VmAgentHttpError } from "@/app/(vm)/lib/vm-command";
import { BRAIN_MODEL_LABEL, type BrainModelId } from "./brain-models";

/**
 * The brain's own settings that are not access (T-217, docs/features/brain.md): "Save what it learns
 * automatically" per agent, and the model for the brain's own calls. Neither needs a code: the
 * switch grants nothing (a read-only agent's token cannot write, so it is sent on only for Read and
 * write), and the model changes what a night costs, not who reaches what. Both live in this
 * database and on the box; `runReconcileBrainSettings` sends them again every hour, so a rebuilt
 * agent or brain gets them back.
 */

type VmRow = typeof vm.$inferSelect;
type ConnectionRow = typeof brainConnection.$inferSelect;
export type Actor = { userId: string; memberRole: string };

/** How the switch and the model reach the boxes; tests pass their own. */
export type BrainSettingsDeps = {
  sendCapture?: (agent: VmRow, enabled: boolean) => Promise<unknown>;
  sendModel?: (box: VmRow, model: BrainModelId, timeoutMs?: number) => Promise<unknown>;
};

/** What the agent's switch is on the box: on only for a Read and write connection with the switch on. */
export function captureOn(c: Pick<ConnectionRow, "scope" | "autoCapture"> | null | undefined): boolean {
  return !!c && c.scope === "read_write" && c.autoCapture;
}

/**
 * A box on a build from before T-217 has no route for it: it needs an Update, not a retry. Its
 * console gate refuses a path it does not list with a 401 before any route is matched; a box
 * without the route behind the gate answers 404.
 */
function tooOld(error: unknown): boolean {
  return error instanceof VmAgentHttpError && (error.status === 401 || error.status === 404);
}

/** Calls to the boxes at once, at most this many: one slow box does not hold up the rest. */
const PARALLEL = 16;
/** The hourly model push: a brain that takes longer is tried again next hour (the helper only reads a file when nothing changed). */
const RECONCILE_MODEL_MS = 30_000;
async function inBatches<T>(items: T[], fn: (item: T) => Promise<boolean>): Promise<number> {
  let n = 0;
  for (let i = 0; i < items.length; i += PARALLEL) {
    const done = await Promise.all(items.slice(i, i + PARALLEL).map((item) => fn(item).catch(() => false)));
    n += done.filter(Boolean).length;
  }
  return n;
}

function requireManage(actor: Actor): void {
  if (!hasPermission(actor.memberRole as MemberRole, "manageAgents")) {
    throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can change the brain’s settings." });
  }
}

async function brainOf(organizationId: string) {
  const row = await db.query.brain.findFirst({ where: eq(brain.organizationId, organizationId) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "This organization has no brain." });
  return row;
}

function agentName(row: { name: string; config?: { metadata: unknown } | null }): string {
  return (row.config?.metadata as { displayName?: string } | null)?.displayName || row.name;
}

/** "Save what it learns automatically", for one connected agent. */
export async function runSetBrainCapture(
  organizationId: string,
  actor: Actor,
  input: { agentVmId: string; enabled: boolean },
  deps: BrainSettingsDeps = {},
): Promise<{ ok: true; enabled: boolean }> {
  requireManage(actor);
  const brainRow = await brainOf(organizationId);
  const connection = await db.query.brainConnection.findFirst({
    where: and(eq(brainConnection.brainId, brainRow.id), eq(brainConnection.agentVmId, input.agentVmId), eq(brainConnection.organizationId, organizationId)),
  });
  if (!connection) throw new ORPCError("NOT_FOUND", { message: "That agent doesn’t use the brain." });
  const agent = await db.query.vm.findFirst({
    where: and(eq(vm.id, input.agentVmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")),
    with: { config: { columns: { metadata: true } } },
  });
  if (!agent) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  if (connection.autoCapture === input.enabled) return { ok: true, enabled: input.enabled };
  const on = captureOn({ scope: connection.scope, autoCapture: input.enabled });
  // Turning it on is sent to the agent first, so the page never says on for an agent that did not
  // take it. Off is recorded whatever the agent says: the hourly job sends it again until it does.
  if (input.enabled && on) {
    if (agent.status !== "running") {
      throw new ORPCError("PRECONDITION_FAILED", { message: "Start the agent first: the setting is saved on it." });
    }
    try {
      await (deps.sendCapture ?? setVmBrainCapture)(agent, true);
    } catch (error) {
      console.error("[brain] capture switch not taken by the agent", { vmId: agent.id, error });
      if (tooOld(error)) {
        throw new ORPCError("PRECONDITION_FAILED", { message: "Update this agent first: its software is older than this setting.", cause: error });
      }
      throw new ORPCError("BAD_GATEWAY", { message: "The agent didn’t answer. Try again in a minute.", cause: error });
    }
  }
  await db.update(brainConnection).set({ autoCapture: input.enabled }).where(eq(brainConnection.id, connection.id));
  if (!input.enabled) await sendCapture(agent, false, deps);
  await emit({
    type: "brain.capture.changed",
    organizationId,
    actorUserId: actor.userId,
    payload: { vmId: agent.id, brainId: brainRow.id, enabled: input.enabled, name: agentName(agent) },
  });
  return { ok: true, enabled: input.enabled };
}

/** Best effort: the hourly job sends it again. */
async function sendCapture(agent: VmRow, enabled: boolean, deps: BrainSettingsDeps): Promise<boolean> {
  if (agent.status !== "running") return false;
  try {
    await (deps.sendCapture ?? setVmBrainCapture)(agent, enabled);
    return true;
  } catch (error) {
    // An agent that has not been updated yet has no switch to send: not worth a line every hour.
    if (!tooOld(error)) console.error("[brain] capture switch not sent", { vmId: agent.id, enabled, error });
    return false;
  }
}

/** After a connection was applied or narrowed: the agent's switch follows its scope. */
export async function syncAgentCapture(organizationId: string, agentVmId: string, deps: BrainSettingsDeps = {}): Promise<boolean> {
  const [agent, connection] = await Promise.all([
    db.query.vm.findFirst({ where: and(eq(vm.id, agentVmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")) }),
    db.query.brainConnection.findFirst({ where: and(eq(brainConnection.agentVmId, agentVmId), eq(brainConnection.organizationId, organizationId)) }),
  ]);
  if (!agent) return false;
  return sendCapture(agent, captureOn(connection), deps);
}

/** The model for the brain's own calls. */
export async function runSetBrainModel(
  organizationId: string,
  actor: Actor,
  input: { model: BrainModelId },
  deps: BrainSettingsDeps = {},
): Promise<{ ok: true; model: BrainModelId }> {
  requireManage(actor);
  const brainRow = await brainOf(organizationId);
  if (brainRow.model === input.model) return { ok: true, model: input.model };
  const box = brainRow.vmId
    ? await db.query.vm.findFirst({ where: and(eq(vm.id, brainRow.vmId), eq(vm.organizationId, organizationId), eq(vm.role, "gbrain")) })
    : null;
  if (!box || box.status !== "running") {
    throw new ORPCError("PRECONDITION_FAILED", { message: "The brain isn’t running. Change its model once it is." });
  }
  if (box.diskState === "locked") {
    throw new ORPCError("PRECONDITION_FAILED", { message: "The brain’s disk is locked. Open it first, then change the model." });
  }
  try {
    await (deps.sendModel ?? setVmBrainModel)(box, input.model);
  } catch (error) {
    console.error("[brain] model not taken by the brain", { vmId: box.id, error });
    if (tooOld(error)) {
      throw new ORPCError("PRECONDITION_FAILED", { message: "Update the brain first: its software is older than this setting.", cause: error });
    }
    throw new ORPCError("BAD_GATEWAY", { message: "The brain didn’t take the model. It may be starting; try again in a minute.", cause: error });
  }
  await db.update(brain).set({ model: input.model }).where(eq(brain.id, brainRow.id));
  await emit({
    type: "brain.model.changed",
    organizationId,
    actorUserId: actor.userId,
    payload: { brainId: brainRow.id, model: input.model, label: BRAIN_MODEL_LABEL[input.model], from: brainRow.model },
  });
  return { ok: true, model: input.model };
}

/**
 * Every hour, from the brain job: each running brain gets its model again and each running connected
 * agent its switch. Both are a no-op on a box that has them.
 */
export async function runReconcileBrainSettings(deps: BrainSettingsDeps = {}): Promise<{ models: number; switches: number }> {
  const brains = await db
    .select({ model: brain.model, box: vm })
    .from(brain)
    .innerJoin(vm, and(eq(vm.id, brain.vmId), eq(vm.role, "gbrain")));
  const models = await inBatches(
    brains.filter((b) => b.box.status === "running" && b.box.diskState !== "locked"),
    async ({ box, model }) => {
      try {
        await (deps.sendModel ?? setVmBrainModel)(box, model as BrainModelId, RECONCILE_MODEL_MS);
        return true;
      } catch (error) {
        if (!tooOld(error)) console.error("[brain] model not sent", { vmId: box.id, error });
        return false;
      }
    },
  );
  const rows = await db
    .select({ connection: brainConnection, agent: vm })
    .from(brainConnection)
    .innerJoin(vm, eq(vm.id, brainConnection.agentVmId));
  // Read and write connections only: a read-only agent's token cannot write, so its switch does not
  // matter (narrowing sends it off once). A locked disk has no state directory to write to.
  const switches = await inBatches(
    rows.filter(({ connection, agent }) => connection.scope === "read_write" && agent.diskState !== "locked"),
    ({ connection, agent }) => sendCapture(agent, captureOn(connection), deps),
  );
  return { models, switches };
}
