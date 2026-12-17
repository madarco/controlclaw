import "server-only";
import { and, eq, gte, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { egressHourly } from "@/lib/db/schema/activity";
import { loadDashboardHealth } from "@/app/(health)/lib/health.server";
import { dashboardNotices } from "@/app/(health)/lib/health-rules";
import { DAY_MS, type EgressCounts } from "@/app/(activity)/lib/stats";
import { notBoxOwnCall } from "@/app/(activity)/lib/stats.server";
import { WRAPPER_TOOL_NAMES } from "@/app/(activity)/lib/sessions";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { ABANDONED_AFTER_MS, HEARTBEAT_CHAIN_MIN, HEARTBEAT_EVERY_MS, periodicHeartbeats, SESSION_MAX_MS } from "@/app/(activity)/lib/sessions";
import { emptyTraffic, foldEgressRollup, pickLastAction, unreachableFrom, type AgentDoing, type AgentLastAction, type AgentLive, type AgentTraffic, type EgressHourRow } from "./agent-live";

/**
 * The Overview's and the Agents list's numbers (docs/plans/console-v3.md, unit 7): the
 * organization's requests and blocked requests, each agent's traffic line, and each agent's last
 * action. Two reads for the whole organization, however many agents it has.
 */

/** Requests that held the connection longer than this are long-polls (Telegram's `getUpdates`), not actions. */
const LONG_POLL_MS = 25_000;

/** How far back a last tool call is looked for. Older than this, the list says "Nothing yet". */
const LAST_TOOL_DAYS = 7;
/**
 * How far back a last request is looked for. Shorter, because long-polls are left out by a filter
 * the index does not hold: an agent whose only traffic is Telegram's `getUpdates` (about three
 * thousand a day) would otherwise have a week of them read on every load.
 */
const LAST_REQUEST_DAYS = 1;

/**
 * The last two days of the `egress_hourly` rollup (firewall-overview-charts.md, step 1): one row per
 * agent, hour and status, so a busy organization is a few hundred rows rather than every request of
 * 48 hours. Rows with no agent (`vm_id` "", the firewall's own traffic) count for the organization.
 */
async function egressRollup(organizationId: string, since: Date): Promise<EgressHourRow[]> {
  // The hour as epoch seconds: `extract(epoch …)` reads a timestamp without time zone as UTC,
  // where a Date from the driver could be read as the server's local time.
  const epoch = sql<string>`extract(epoch from ${egressHourly.hour})::bigint`;
  const rows = await db
    .select({ vmId: egressHourly.vmId, epoch, status: egressHourly.status, count: egressHourly.count })
    .from(egressHourly)
    .where(and(eq(egressHourly.organizationId, organizationId), gte(egressHourly.hour, since)));
  return rows.map((r) => ({ vmId: r.vmId || null, hour: new Date(Number(r.epoch) * 1000), status: r.status, count: r.count }));
}

type ActionRow = { vm_id: string; kind: "tool" | "request"; status: string; what: string | null; host: string | null; at: string };

/**
 * Each agent's newest tool call and newest request, two backward index walks per agent on
 * (organization_id, vm_id, source, occurred_at) (migration 0119). The generic `tool_call` and `dispatch_action` rows are left out (every tool call
 * also ships as itself, agent-stats.md), and so are long-polls, which would otherwise make every
 * agent with Telegram read "GET · api.telegram.org" forever.
 */
async function lastActions(organizationId: string, vmIds: readonly string[], now: Date): Promise<Map<string, AgentLastAction>> {
  if (vmIds.length === 0) return new Map();
  const toolsSince = new Date(now.getTime() - LAST_TOOL_DAYS * DAY_MS).toISOString();
  const requestsSince = new Date(now.getTime() - LAST_REQUEST_DAYS * DAY_MS).toISOString();
  const res = (await db.execute(sql`
    select v.id as vm_id, x.kind, x.status, x.what, x.host, to_char(x.occurred_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at
    from unnest(array[${sql.join(
      vmIds.map((id) => sql`${id}`),
      sql`, `,
    )}]::text[]) as v(id)
    cross join lateral (
      (select 'tool' as kind, a.status, a.detail->>'toolName' as what, null::text as host, a.occurred_at
       from agent_activity a
       where a.organization_id = ${organizationId} and a.vm_id = v.id and a.source = 'tool_action' and a.occurred_at >= ${toolsSince}
         and coalesce(a.detail->>'toolName', '') not in ('', ${sql.join(WRAPPER_TOOL_NAMES.map((n) => sql`${n}`), sql`, `)})
       order by a.occurred_at desc limit 1)
      union all
      (select 'request' as kind, a.status, a.detail->>'method' as what, a.detail->>'host' as host, a.occurred_at
       from agent_activity a
       where a.organization_id = ${organizationId} and a.vm_id = v.id and a.source = 'egress' and a.occurred_at >= ${requestsSince} and ${notBoxOwnCall("a")}
         and coalesce((a.detail->>'durationMs')::numeric, 0) <= ${LONG_POLL_MS}
       order by a.occurred_at desc limit 1)
    ) x
  `)) as unknown as { rows: ActionRow[] };
  const tools = new Map<string, AgentLastAction>();
  const requests = new Map<string, AgentLastAction>();
  for (const r of res.rows) {
    const action: AgentLastAction = {
      source: r.kind === "tool" ? "tool_action" : "egress",
      status: r.status,
      what: r.what || (r.kind === "tool" ? "tool" : "request"),
      host: r.host || null,
      at: r.at,
    };
    (r.kind === "tool" ? tools : requests).set(r.vm_id, action);
  }
  const out = new Map<string, AgentLastAction>();
  for (const id of vmIds) {
    const a = pickLastAction(tools.get(id) ?? null, requests.get(id) ?? null);
    if (a) out.set(id, a);
  }
  return out;
}

type DoingRow = { vm_id: string; kind: "working" | "meeting" | "call"; title: string | null; since: string; run_id: string | null; trigger: string | null; session_key: string | null };

/**
 * What each agent is busy with (agent-stats step 5): a meeting or call the box reported as going,
 * else its newest run that is still `started`, was asked for by somebody (not a heartbeat or a
 * scheduled job, by the box's `trigger`, nor one of OpenClaw's internal sessions), and has shown a
 * sign of life (its start or a tool call) within `ABANDONED_AFTER_MS`, as the timeline decides.
 * Bounded reads per agent on the activity and session indexes.
 */
async function agentsDoing(organizationId: string, vmIds: readonly string[], now: Date): Promise<Map<string, AgentDoing>> {
  if (vmIds.length === 0) return new Map();
  const runsSince = new Date(now.getTime() - DAY_MS).toISOString();
  const aliveSince = new Date(now.getTime() - ABANDONED_AFTER_MS).toISOString();
  const sessionsSince = new Date(now.getTime() - SESSION_MAX_MS).toISOString();
  const res = (await db.execute(sql`
    select v.id as vm_id, x.kind, x.title, to_char(x.since, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as since, x.run_id, x.trigger, x.session_key
    from unnest(array[${sql.join(
      vmIds.map((id) => sql`${id}`),
      sql`, `,
    )}]::text[]) as v(id)
    cross join lateral (
      select * from (
        (select case when s.kind = 'call' then 'call' else 'meeting' end as kind, null::text as title, s.started_at as since, 0 as rank,
                null::text as run_id, null::text as trigger, null::text as session_key
         from agent_session s
         where s.organization_id = ${organizationId} and s.vm_id = v.id and s.ended_at is null and s.started_at >= ${sessionsSince}
         order by s.started_at desc limit 1)
        union all
        (select 'working' as kind, a.detail->>'title' as title, coalesce(a.started_at, a.occurred_at) as since, 1 as rank,
                a.detail->>'runId' as run_id, a.detail->>'trigger' as trigger, a.detail->>'sessionKey' as session_key
         from agent_activity a
         where a.organization_id = ${organizationId} and a.vm_id = v.id and a.source = 'agent_run' and a.status = 'started'
           and a.occurred_at >= ${runsSince}
           and coalesce(a.detail->>'trigger', '') not in ('heartbeat', 'cron')
           and coalesce(a.detail->>'sessionKey', '') !~* ':(cron|subagent|heartbeat|hook|probe|acp)(:|$)'
           and (a.occurred_at >= ${aliveSince} or exists (
             select 1 from agent_activity t
             where t.organization_id = ${organizationId} and t.vm_id = v.id and t.source = 'tool_action'
               and t.occurred_at >= ${aliveSince} and t.detail->>'runId' = a.detail->>'runId'))
         order by a.occurred_at desc limit 1)
      ) y order by rank limit 1
    ) x
  `)) as unknown as { rows: DoingRow[] };
  const beats = await heartbeatRuns(organizationId, res.rows, now);
  return new Map(
    res.rows.filter((r) => !(r.run_id && beats.has(`${r.vm_id}:${r.run_id}`))).map((r) => [r.vm_id, { kind: r.kind, title: r.title ? r.title.slice(0, 120) : null, since: r.since }]),
  );
}

/** How far back an older agent's runs are read to see whether the one going is part of a heartbeat chain. */
const HEARTBEAT_LOOKBACK_MS = (HEARTBEAT_CHAIN_MIN - 1) * HEARTBEAT_EVERY_MS + 10 * 60_000;

/**
 * The runs going now that are an older agent's heartbeats (no trigger, no title, in the main
 * session, and the end of a chain of runs at the heartbeat interval, `periodicHeartbeats`): such
 * an agent is idle, not working. Read only for the agents whose run going now could be one.
 */
async function heartbeatRuns(organizationId: string, doing: readonly DoingRow[], now: Date): Promise<Set<string>> {
  const suspects = doing.filter((r) => r.kind === "working" && r.run_id && !r.trigger && !r.title);
  if (suspects.length === 0) return new Set();
  const rows = (await db.execute(sql`
    select a.vm_id, a.detail->>'runId' as run_id, a.detail->>'trigger' as trigger, a.detail->>'title' as title, a.detail->>'sessionKey' as session_key,
           to_char(coalesce(a.started_at, a.occurred_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as started_at
    from agent_activity a
    where a.organization_id = ${organizationId} and a.source = 'agent_run'
      and a.vm_id in (${sql.join(
        suspects.map((r) => sql`${r.vm_id}`),
        sql`, `,
      )})
      and a.occurred_at >= ${new Date(now.getTime() - HEARTBEAT_LOOKBACK_MS).toISOString()}
  `)) as unknown as { rows: Array<{ vm_id: string; run_id: string | null; trigger: string | null; title: string | null; session_key: string | null; started_at: string }> };
  const out = new Set<string>();
  for (const s of suspects) {
    const runs = rows.rows.filter((r) => r.vm_id === s.vm_id).map((r) => ({ ...r, sessionKey: r.session_key, startedAt: new Date(r.started_at) }));
    for (const r of periodicHeartbeats(runs)) if (r.run_id === s.run_id) out.add(`${s.vm_id}:${s.run_id}`);
  }
  return out;
}

export async function loadAgentLive({
  organizationId,
  vmIds,
  memberRole,
  now = new Date(),
  timeZone = "UTC",
}: {
  organizationId: string;
  vmIds: readonly string[];
  /** Who reads it: a run's title is the first line of what a person asked, for owners and admins only. */
  memberRole: MemberRole;
  now?: Date;
  timeZone?: string;
}): Promise<{ org: EgressCounts; byVm: Map<string, AgentLive> }> {
  // Two days back from the top of the hour: yesterday's midnight in any zone is inside it.
  const since = new Date(Math.floor((now.getTime() - 2 * DAY_MS) / 3_600_000) * 3_600_000);
  const [rows, actions, doing] = await Promise.all([egressRollup(organizationId, since), lastActions(organizationId, vmIds, now), agentsDoing(organizationId, vmIds, now)]);
  const folded = foldEgressRollup(rows, now, timeZone);
  const showTitles = hasPermission(memberRole, "viewAgentRequestText");
  const byVm = new Map<string, AgentLive>();
  for (const id of vmIds) {
    // An agent with no rows in the rollup sent nothing: a flat line, not a missing one.
    const traffic: AgentTraffic = folded.byVm.get(id) ?? emptyTraffic();
    const busy = doing.get(id) ?? null;
    byVm.set(id, { traffic, lastAction: actions.get(id) ?? null, doing: busy && !showTitles ? { ...busy, title: null } : busy });
  }
  return { org: folded.org, byVm };
}

/** The agents the health check finds unreachable: the dashboard's notices that name an agent. */
export async function unreachableAgents(organizationId: string, now = new Date()): Promise<Set<string>> {
  const h = await loadDashboardHealth(organizationId);
  return unreachableFrom(dashboardNotices(h.firewall, h.agents, h.reach, now));
}

/** What `agents.live` returns to the Agents list. */
export type AgentLiveView = { byVm: Record<string, AgentLive>; unreachable: string[] };

export async function loadAgentLiveView(organizationId: string, memberRole: MemberRole): Promise<AgentLiveView> {
  const now = new Date();
  const agents = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")),
    columns: { id: true },
  });
  const [live, unreachable] = await Promise.all([
    loadAgentLive({ organizationId, vmIds: agents.map((a) => a.id), memberRole, now }),
    unreachableAgents(organizationId, now),
  ]);
  return { byVm: Object.fromEntries(live.byVm), unreachable: [...unreachable] };
}
