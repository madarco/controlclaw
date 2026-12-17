import "server-only";
import { and, desc, eq, gte, isNull, lt, lte, notInArray, or, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { db } from "@/lib/db";
import { agentActivity } from "@/lib/db/schema/activity";
import { agentSession } from "@/lib/db/schema/agent-session";
import { vm } from "@/lib/db/schema/vm";
import { egressCounts } from "@/app/(activity)/lib/stats.server";
import { busyShare, classifyRun, coveredBySession, periodicHeartbeats, runInterval, SCHEDULED_KIND, sessionInterval, WRAPPER_TOOL_NAMES, type RunKind } from "@/app/(activity)/lib/sessions";
import { HOUR_MS } from "@/app/(activity)/lib/stats";
import { TIMELINE_HOURS, type AgentCards, type AgentTimeline, type TimelineBar } from "./agent-stats";

/**
 * The queries behind an agent's Home tab stats (docs/plans/agent-stats.md, steps 1 and 3): the
 * Requests and Blocked cards, and the Last 12 hours timeline. Metadata only: counts, times, kinds.
 */

/** How far back a run that is still `started` is looked for: older ones are long abandoned. */
const STARTED_LOOKBACK_MS = 24 * HOUR_MS;
/**
 * Bounds on what one timeline read pulls in; an agent does not do this many things in a day. The
 * newest rows are read first, so a busy agent loses its oldest ones, not the ones on screen.
 */
const MAX_RUNS = 1000;
const MAX_TOOLS = 5000;
const MAX_SESSIONS = 500;

async function assertAgent(organizationId: string, vmId: string) {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")),
    columns: { id: true },
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
}

/** Requests today and Blocked today, against yesterday at the same time, with their 24 hours. */
export async function agentCards(organizationId: string, vmId: string, timeZone?: string, now = new Date()): Promise<AgentCards> {
  await assertAgent(organizationId, vmId);
  return egressCounts({ organizationId, vmId, now, timeZone });
}

/**
 * One bar per run in the last `hours`, coloured by kind, with the busy share and the tasks done.
 * Runs come from `agent_run` rows; their tool calls (by `runId`) decide Browsing and keep a run
 * that is still going alive. OpenClaw's internal sessions are left out. Meetings and calls come
 * from the box's session records (`agent_session`), one bar each for their whole length; a run of
 * the same kind inside one is not drawn again.
 */
export async function agentTimeline(organizationId: string, vmId: string, now = new Date(), hours = TIMELINE_HOURS): Promise<AgentTimeline> {
  await assertAgent(organizationId, vmId);
  const from = new Date(now.getTime() - hours * HOUR_MS);
  const since = new Date(from.getTime() - STARTED_LOOKBACK_MS);
  const scope = (source: string) =>
    and(eq(agentActivity.organizationId, organizationId), eq(agentActivity.vmId, vmId), eq(agentActivity.source, source), gte(agentActivity.occurredAt, since), lt(agentActivity.occurredAt, new Date(now.getTime() + HOUR_MS)));

  const [runs, tools, sessions] = await Promise.all([
    db
      .select({
        status: agentActivity.status,
        startedAt: sql<Date>`coalesce(${agentActivity.startedAt}, ${agentActivity.occurredAt})`.mapWith(agentActivity.occurredAt),
        occurredAt: agentActivity.occurredAt,
        runId: sql<string | null>`${agentActivity.detail}->>'runId'`,
        sessionKey: sql<string | null>`${agentActivity.detail}->>'sessionKey'`,
        trigger: sql<string | null>`${agentActivity.detail}->>'trigger'`,
        title: sql<string | null>`${agentActivity.detail}->>'title'`,
      })
      .from(agentActivity)
      .where(scope("agent_run"))
      .orderBy(desc(agentActivity.occurredAt))
      .limit(MAX_RUNS),
    db
      .select({
        occurredAt: agentActivity.occurredAt,
        toolName: sql<string | null>`${agentActivity.detail}->>'toolName'`,
        runId: sql<string | null>`${agentActivity.detail}->>'runId'`,
      })
      .from(agentActivity)
      .where(and(scope("tool_action"), notInArray(sql`coalesce(${agentActivity.detail}->>'toolName', '')`, [...WRAPPER_TOOL_NAMES])))
      .orderBy(desc(agentActivity.occurredAt))
      .limit(MAX_TOOLS),
    db
      .select({ kind: agentSession.kind, startedAt: agentSession.startedAt, endedAt: agentSession.endedAt })
      .from(agentSession)
      .where(
        and(
          eq(agentSession.organizationId, organizationId),
          eq(agentSession.vmId, vmId),
          gte(agentSession.startedAt, since),
          // The sink clamps a box's clock to the console's now, so a session can start exactly now.
          lte(agentSession.startedAt, now),
          or(isNull(agentSession.endedAt), gte(agentSession.endedAt, from)),
        ),
      )
      .orderBy(agentSession.startedAt)
      .limit(MAX_SESSIONS),
  ]);

  const byRun = new Map<string, { names: string[]; last: Date }>();
  for (const t of tools) {
    if (!t.runId) continue;
    const entry = byRun.get(t.runId) ?? { names: [], last: t.occurredAt };
    if (t.toolName) entry.names.push(t.toolName);
    if (t.occurredAt > entry.last) entry.last = t.occurredAt;
    byRun.set(t.runId, entry);
  }

  const bars: TimelineBar[] = [];
  const spans: Array<{ kind: RunKind; start: Date; end: Date }> = [];
  for (const sess of sessions) {
    const kind = sess.kind === "call" ? "call" : sess.kind === "meeting" ? "meeting" : null;
    if (!kind) continue;
    const { start, end, running } = sessionInterval(sess, now);
    if (end <= from) continue;
    spans.push({ kind, start, end });
    bars.push({ kind, start: start.toISOString(), end: end.toISOString(), running, status: running ? "started" : "succeeded" });
  }
  let tasksDone = 0;
  // An older agent sends no trigger: its heartbeats are told by their clock.
  const beats = periodicHeartbeats(runs);
  for (const run of runs) {
    const used = run.runId ? byRun.get(run.runId) : undefined;
    const kind = beats.has(run) ? SCHEDULED_KIND : classifyRun(run.sessionKey, used?.names ?? [], run.trigger, run.title);
    if (!kind) continue;
    const { start, end, running } = runInterval(run, used?.last ?? null, now);
    if (end <= from || start >= now) continue;
    // A task the agent finished counts whether or not it has a bar of its own; a scheduled run is
    // the agent's own, not a task.
    if (run.status === "succeeded" && kind !== SCHEDULED_KIND) tasksDone++;
    if (coveredBySession(kind, start, spans)) continue;
    bars.push({ kind, start: start.toISOString(), end: end.toISOString(), running, status: run.status, title: run.title && kind !== SCHEDULED_KIND ? run.title.slice(0, 120) : null });
  }
  bars.sort((a, b) => a.start.localeCompare(b.start));
  const busy = busyShare(
    bars.filter((b) => b.kind !== SCHEDULED_KIND).map((b) => ({ start: new Date(b.start), end: new Date(b.end) })),
    from,
    now,
  );
  return { from: from.toISOString(), to: now.toISOString(), bars, busy, tasksDone };
}
