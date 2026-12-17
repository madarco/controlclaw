import "server-only";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { user } from "@/lib/db/schema/auth";
import { vm, type VmStopReason } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import { getServer, lastPowerActionIsOff } from "./hetzner";

/**
 * Why a box is stopped (docs/features/stop-reasons.md): the writers. Every path that stops a box
 * notes its reason first, before the power-off, so a look at Hetzner in between never reads a stop
 * the console made as one nobody made. Every path that starts one clears it.
 */

const NOTE_MAX = 200;

/** A reason with who made it: the person's name as it is now, kept with the reason. */
export async function reasonBy(
  userId: string | null | undefined,
  kind: "person" | "admin",
  layer: VmStopReason["layer"],
  note?: string | null,
  at: Date = new Date(),
): Promise<VmStopReason> {
  const row = userId ? await db.query.user.findFirst({ where: eq(user.id, userId), columns: { name: true, email: true } }) : null;
  const name = row?.name?.trim() || row?.email || undefined;
  const trimmed = note?.trim().slice(0, NOTE_MAX);
  return { kind, layer, at: at.toISOString(), ...(userId ? { by: { userId, ...(name ? { name } : {}) } } : {}), ...(trimmed ? { note: trimmed } : {}) };
}

export function reasonOf(kind: VmStopReason["kind"], layer: VmStopReason["layer"], at: Date = new Date(), extra: Partial<VmStopReason> = {}): VmStopReason {
  return { kind, layer, at: at.toISOString(), ...extra };
}

export async function setStopReason(vmId: string, reason: VmStopReason): Promise<void> {
  await db.update(vm).set({ stopReason: reason }).where(eq(vm.id, vmId));
}

/** Cleared by a start. With `kinds`, only a reason of those kinds (a snapshot clears its own, not a person's). */
export async function clearStopReason(vmId: string, kinds?: readonly VmStopReason["kind"][]): Promise<void> {
  const only = kinds?.length ? sql`${vm.stopReason}->>'kind' in (${sql.join(kinds.map((k) => sql`${k}`), sql`, `)})` : undefined;
  await db.update(vm).set({ stopReason: null }).where(and(eq(vm.id, vmId), only));
}

/** How long a row must have stood still before an off server counts as unexpected: a stop in flight writes its reason first, then waits on Hetzner. */
export const SETTLED_MS = 3 * 60_000;

type Watched = { id: string; organizationId: string | null; role: string; status: string; stopReason: VmStopReason | null; hetznerServerId: number | null; updatedAt: Date; provider?: string | null };

/**
 * A box the database has as running, with no reason for its server, whose server Hetzner has as off: nobody here
 * stopped it. Recorded as off with the reason `unexpected`, and whether Hetzner's last power action
 * was a power-off (at Hetzner) or not (shut down from inside). Returns the reason, or null when the
 * box is not such a box. Asks Hetzner, so only for a box already known to be silent.
 */
export async function noticeServerOff(row: Watched, now: Date = new Date(), deps: { status?: (serverId: number) => Promise<string | null>; byProvider?: (serverId: number) => Promise<boolean> } = {}): Promise<VmStopReason | null> {
  // A reason for OpenClaw alone (a person's Stop, a doctor run) says nothing about the server.
  // A box in Docker has no server id: its caller passes what Docker says as `status`
  // (docs/features/docker-agents.md), and there is no provider's action log to read.
  const docker = row.provider === "docker" && !!deps.status;
  if (row.status !== "running" || row.stopReason?.layer === "server" || (row.hetznerServerId == null && !docker)) return null;
  if (now.getTime() - row.updatedAt.getTime() < SETTLED_MS) return null;
  const status = await (deps.status ?? (async (id) => (await getServer(id)).server?.status ?? null))(row.hetznerServerId ?? 0);
  if (status !== "off") return null;
  let how: VmStopReason["how"] = "inside";
  try {
    if (!docker && (await (deps.byProvider ?? lastPowerActionIsOff)(row.hetznerServerId!))) how = "provider";
  } catch {
    // Without the actions it is still off and still unexpected; "inside" is the plainer guess.
  }
  const reason = reasonOf("unexpected", "server", now, { how });
  // Only while nothing else wrote meanwhile: a Stop pressed this second keeps its own reason.
  const done = await db
    .update(vm)
    .set({ status: "off", stopReason: reason })
    .where(and(eq(vm.id, row.id), eq(vm.status, "running"), or(isNull(vm.stopReason), sql`${vm.stopReason}->>'layer' <> 'server'`)))
    .returning({ id: vm.id });
  if (done.length === 0) return null;
  if (row.organizationId) await emit({ type: "vm.stopped_unexpectedly", organizationId: row.organizationId, payload: { vmId: row.id, role: row.role, how } });
  return reason;
}

/**
 * A box recorded as stopped unexpectedly that has been heard from since (its firewall reached it,
 * or the firewall checked in): it was started outside the console. Back to running.
 */
export async function noticeServerBack(row: Pick<Watched, "id" | "organizationId" | "status" | "stopReason">, seenAt: Date | null | undefined): Promise<boolean> {
  if (row.status !== "off" || row.stopReason?.kind !== "unexpected" || !seenAt) return false;
  if (seenAt.getTime() <= Date.parse(row.stopReason.at)) return false;
  const done = await db
    .update(vm)
    .set({ status: "running", stopReason: null })
    .where(and(eq(vm.id, row.id), eq(vm.status, "off"), sql`${vm.stopReason}->>'kind' = 'unexpected'`))
    .returning({ id: vm.id });
  return done.length > 0;
}

/** The reason for a stop asked through the console, its MCP, or an agent's own MCP (which runs as a person, with the client `agent:<id>`). */
export async function reasonFromCall(
  context: { session: { userId: string }; principal?: { kind: string; clientId?: string } },
  layer: VmStopReason["layer"],
  note?: string | null,
): Promise<VmStopReason> {
  const client = context.principal?.kind === "user" ? context.principal.clientId : undefined;
  if (client?.startsWith("agent:")) return reasonOf("agent", layer, new Date(), { by: { vmId: client.slice("agent:".length) } });
  return reasonBy(context.session.userId, "person", layer, note);
}
