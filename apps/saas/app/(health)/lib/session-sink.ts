import { lt, sql } from "drizzle-orm";
import { z } from "zod";
import { db, cuid } from "@/lib/db";
import { agentSession } from "@/lib/db/schema/agent-session";
import { ACTIVITY_RETENTION_DAYS } from "@/app/(activity)/lib/activity-ingest.schema";
import type { ActivitySink } from "@/app/(vm)/lib/activity-sinks";

/**
 * `session` records from an agent's session shipper (rust/bins/vm-agent/src/platform/session_shipper.rs):
 * when a meeting or a call started and ended. Into `agent_session`, one row per (agent, kind, id):
 * the record with the end updates the one sent while it was going.
 */

export const sessionRecordSchema = z
  .object({
    source: z.literal("session"),
    kind: z.enum(["meeting", "call"]),
    session_id: z.string().min(1).max(128),
    /** Unix milliseconds on the box. */
    started_at: z.number().finite(),
    ended_at: z.number().finite().nullable().default(null),
  })
  .strip();
export type SessionRecord = z.infer<typeof sessionRecordSchema>;

/**
 * Box clocks drift: inside the retention window, and never after the console's now, so a call on a
 * box whose clock runs ahead is drawn as it starts rather than minutes later.
 */
function clamp(ms: number, now: number): Date {
  return new Date(Math.min(Math.max(ms, now - ACTIVITY_RETENTION_DAYS * 24 * 60 * 60 * 1000), now));
}

export const sessionSink: ActivitySink<SessionRecord> = {
  source: "session",
  schema: sessionRecordSchema,
  roles: ["openclaw"],
  async write(records, ctx) {
    // One row per session in the batch: the latest word on it (an end beats none).
    const byKey = new Map<string, SessionRecord>();
    for (const r of records) {
      const key = `${r.kind}:${r.session_id}`;
      const prev = byKey.get(key);
      if (!prev || (prev.ended_at === null && r.ended_at !== null)) byKey.set(key, r);
    }
    if (!byKey.size) return 0;
    const rows = [...byKey.values()].map((r) => {
      const startedAt = clamp(r.started_at, ctx.now);
      const endedAt = r.ended_at === null ? null : clamp(r.ended_at, ctx.now);
      return { id: cuid(), organizationId: ctx.organizationId, vmId: ctx.vmId, kind: r.kind, externalId: r.session_id, startedAt, endedAt: endedAt && endedAt < startedAt ? startedAt : endedAt };
    });
    const written = await db
      .insert(agentSession)
      .values(rows)
      .onConflictDoUpdate({
        target: [agentSession.vmId, agentSession.kind, agentSession.externalId],
        // An end is never taken back by a late "still going", and only moves later: a meeting that
        // went on after an end was written (a mode switch) gets its real end. The start never moves later.
        set: {
          endedAt: sql`case when excluded.ended_at is null then ${agentSession.endedAt} else greatest(coalesce(${agentSession.endedAt}, excluded.ended_at), excluded.ended_at) end`,
          startedAt: sql`least(${agentSession.startedAt}, excluded.started_at)`,
        },
      })
      .returning({ id: agentSession.id });
    return written.length;
  },
};

/** The nightly prune: sessions that started before the activity log's retention go with it. */
export async function pruneAgentSessions(now = new Date()): Promise<{ deleted: number }> {
  const cutoff = new Date(now.getTime() - ACTIVITY_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const gone = await db.delete(agentSession).where(lt(agentSession.startedAt, cutoff)).returning({ id: agentSession.id });
  return { deleted: gone.length };
}
