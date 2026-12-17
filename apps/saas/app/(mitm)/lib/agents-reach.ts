import type { VmAgentsReach } from "@/lib/db/schema/vm";
import type { FirewallHeartbeat } from "./firewall.schema";

/** The beat's `agents_reach` as the `vm.agents_reach` column keeps it. */
export function agentsReachFromBeat(reach: NonNullable<FirewallHeartbeat["agents_reach"]>, now: Date): VmAgentsReach {
  const iso = (ms: number) => new Date(ms).toISOString();
  return {
    at: now.toISOString(),
    agents: Object.fromEntries(reach.map((r) => [r.vm_id, { ok: r.ok, at: iso(r.at), lastOkAt: r.last_ok_at === null ? null : iso(r.last_ok_at), ...(r.down_since !== undefined ? { downSince: r.down_since === null ? null : iso(r.down_since) } : {}), error: r.error }])),
  };
}

/**
 * `agents_reach` with the beat's `doctor_keys`. Either can come alone: a beat with no reach round yet
 * keeps the last reach, and one from a firewall without Doctor keeps the last keys.
 */
export function agentsReachWithKeys(prev: VmAgentsReach | null, beat: Pick<FirewallHeartbeat, "agents_reach" | "doctor_keys" | "agents_moved">, now: Date): VmAgentsReach {
  const reach = beat.agents_reach ? agentsReachFromBeat(beat.agents_reach, now) : { at: prev?.at ?? now.toISOString(), agents: prev?.agents ?? {} };
  const doctorKeys = beat.doctor_keys ?? prev?.doctorKeys;
  // Sent only when there is somebody, with every beat: a beat that carries a reach round and no
  // list means nobody (any more). A beat with neither keeps what was known.
  const moved = beat.agents_moved ? Object.fromEntries(beat.agents_moved.map((m) => [m.vm_id, { pinned: m.pinned, now: m.now }])) : beat.agents_reach ? undefined : prev?.moved;
  return { ...reach, ...(doctorKeys ? { doctorKeys } : {}), ...(moved && Object.keys(moved).length ? { moved } : {}) };
}
