import { ORPCError } from "@orpc/server";
import { authedProcedure } from "@/lib/orpc";
import { getFindingDetail } from "./finding.server";
import { askFindingInput, findingDoctorInput, getFindingInput, type FindingDetail } from "./finding.schema";
import { askFindingQuestion, getFindingSession as getFindingSessionView } from "@/app/(mitm)/lib/log-review-session.server";
import type { FindingSession } from "@/app/(mitm)/lib/log-review-session";
import { db } from "@/lib/db";
import { event } from "@/lib/db/schema/events";
import { agentActivity } from "@/lib/db/schema/activity";
import { aiFindingReview } from "@/lib/db/schema/ai-finding-review";
import { vm } from "@/lib/db/schema/vm";
import { and, count, desc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { repeatEmailed } from "@/app/(mitm)/lib/log-review-notify.server";
import {
  listActivityInputSchema,
  AUDIT_STATUS_TO_VERDICT,
  FINDING_SEVERITY_TO_VERDICT,
  SOURCE_TO_ACTIVITY_SOURCES,
  VERDICT_TO_ACTIVITY_STATUS,
  VERDICT_TO_AUDIT_STATUSES,
  VERDICT_TO_EVENT_TYPE,
  VERDICT_TO_FINDING_SEVERITY,
  type ActivityCounts,
  type ActivityRow,
  type ListActivityInput,
  type ListActivityOutput,
} from "./activity.schema";
import { deriveAuditRow, deriveBrainRow, deriveConnectorRunRow, deriveFindingRow, deriveMcpRow, deriveNetworkRow, deriveRow, LOGINS_SOURCE } from "./derive";
import { customerVisibleEvents } from "@/lib/events";
import { notBoxOwnCall } from "./stats.server";
import { WRAPPER_TOOL_NAMES } from "./sessions";
import { hasPermission, type MemberRole } from "@/lib/permissions";

/** Escape SQL LIKE wildcards (`_`, `%`, `\`) so a literal `_` doesn't match every character. */
function likePattern(q: string): string | null {
  const escaped = q.replace(/[\\%_]/g, "\\$&");
  return escaped ? `%${escaped}%` : null;
}

/** Whether a search is for the Website logins rows by their source name (at least "login"). */
function isLoginsSearch(q: string): boolean {
  const t = q.trim().toLowerCase();
  return t.length >= 5 && LOGINS_SOURCE.toLowerCase().includes(t);
}

export async function runListActivity(
  organizationId: string,
  input: ListActivityInput,
  memberRole: MemberRole,
): Promise<ListActivityOutput> {
  if (input.source === "decisions") return listDecisionActivity(organizationId, input);
  return listAgentActivity(organizationId, { ...input, source: input.source }, memberRole);
}

/**
 * A routine request (`isRoutineRecord`, decided when it came in): a model call or a channel's polling
 * through the rules ControlClaw added for them, with the organization's own key, answered without an
 * error. The firewall's AI log review skips exactly these, so none can carry a finding.
 */
const ROUTINE = sql`(${agentActivity.detail} ? 'routine')`;

/**
 * A finding shown as a count on an earlier one: a repeat not emailed for itself (`repeatEmailed`).
 * Needs the review joined, and its first finding's review as `hr`.
 */
const headReview = alias(aiFindingReview, "hr");
const HIDDEN_REPEAT = sql`(${aiFindingReview.repeatOf} is not null and not ${repeatEmailed("ai_finding_review", "hr")})`;
/** The same for a repeat `rr` of the row's own finding, whose review is the joined one. */
const COUNTED_REPEAT = sql`not ${repeatEmailed("rr", "ai_finding_review")}`;

/**
 * Network, Tools and Runs views: rows from `agent_activity`. Network rows carry a verdict
 * (allowed / asked / blocked); tool and run rows carry OpenClaw's status word, folded into the
 * same three filter slots (succeeded / running / failed).
 */
async function listAgentActivity(
  organizationId: string,
  input: ListActivityInput & { source: Exclude<ListActivityInput["source"], "decisions"> },
  memberRole: MemberRole,
): Promise<ListActivityOutput> {
  const isNetwork = input.source === "network";
  const isFindings = input.source === "findings";
  const isConnectors = input.source === "connectors";
  const isBrain = input.source === "brain";
  const isMcp = input.source === "mcp";
  const sources = SOURCE_TO_ACTIVITY_SOURCES[input.source];
  const orgFilter = and(
    eq(agentActivity.organizationId, organizationId),
    inArray(agentActivity.source, sources),
    // OpenClaw's generic wrapper (`tool_call`, `dispatch_action`; it is shipped only when it failed
    // or was blocked since T-163), shipped next to the real tool by agents from before
    // T-163. The real tool's row is the one to show; a wrapper that failed or was blocked may be
    // the only row of the attempt, and stays.
    input.source === "tools"
      ? sql`not (${inArray(agentActivity.summary, [...WRAPPER_TOOL_NAMES])} and ${agentActivity.status} in ('started', 'succeeded'))`
      : undefined,
    // The boxes' own calls to ControlClaw and their backups, stored before the ingest dropped them.
    isNetwork ? notBoxOwnCall() : undefined,
  );
  const qPattern = likePattern(input.q);
  // A run's `title` is the first line of what a person asked the agent: for owners and admins only
  // (viewAgentRequestText). A member's search leaves it out, or a guessed word would tell them
  // whether a run's title has it. The rows themselves never carry it (`deriveAuditRow`).
  const searchedDetail = hasPermission(memberRole, "viewAgentRequestText")
    ? sql`${agentActivity.detail}`
    : sql`(${agentActivity.detail} - 'title')`;
  const qFilter: SQL | undefined = qPattern
    ? or(
        ilike(agentActivity.summary, qPattern),
        sql`${searchedDetail}::text ILIKE ${qPattern}`,
        ilike(vm.name, qPattern),
        // "Website logins" is what the rows say in their source slot, and it is in no column:
        // typing it (or part of it) finds every row that carries a login.
        ...(isNetwork && isLoginsSearch(input.q) ? [sql`${agentActivity.detail} ? 'login'`] : []),
      )
    : undefined;
  const verdictFilter: SQL | undefined =
    input.verdict === "all"
      ? undefined
      : isNetwork
        ? eq(agentActivity.status, VERDICT_TO_ACTIVITY_STATUS[input.verdict])
        : isFindings
          ? eq(agentActivity.status, VERDICT_TO_FINDING_SEVERITY[input.verdict])
          : inArray(agentActivity.status, VERDICT_TO_AUDIT_STATUSES[input.verdict]);
  // Org-scoped join: a row can only ever show the name of a box in the same org.
  const joinOn = and(eq(vm.id, agentActivity.vmId), eq(vm.organizationId, agentActivity.organizationId));
  // Routine traffic is left out of the list and its counts, unless asked for or searched for (a
  // search is how a person looks at one site or rule).
  const hideRoutine = isNetwork && !input.routine && !qPattern;
  const routineFilter = hideRoutine ? sql`not ${ROUTINE}` : undefined;
  // Findings: a repeat of an earlier finding is a count on that one (log-review-investigate.server.ts),
  // unless it is emailed for itself (`repeatEmailed`).
  const repeatFilter = isFindings ? sql`not ${HIDDEN_REPEAT}` : undefined;

  const [rawRows, statusCounts] = await Promise.all([
    db
      .select({
        id: agentActivity.id,
        source: agentActivity.source,
        status: agentActivity.status,
        summary: agentActivity.summary,
        detail: agentActivity.detail,
        occurredAt: agentActivity.occurredAt,
        vmName: vm.name,
        vmId: vm.id,
        dedupeKey: agentActivity.dedupeKey,
        review: aiFindingReview.status,
        ...(isFindings
          ? {
              repeats: sql<number>`(select count(*)::int from ai_finding_review rr where rr.repeat_of = ${agentActivity.id} and ${COUNTED_REPEAT})`,
              repeatLast: sql<Date | null>`(select max(ra.occurred_at) from ai_finding_review rr join agent_activity ra on ra.id = rr.activity_id where rr.repeat_of = ${agentActivity.id} and ${COUNTED_REPEAT})`.mapWith(agentActivity.occurredAt),
            }
          : {}),
      })
      .from(agentActivity)
      .leftJoin(vm, joinOn)
      // A finding's investigation (docs/plans/ai-log-review-agent.md); null on every other row.
      .leftJoin(aiFindingReview, eq(aiFindingReview.activityId, agentActivity.id))
      .leftJoin(headReview, isFindings ? eq(headReview.activityId, aiFindingReview.repeatOf) : sql`false`)
      .where(and(orgFilter, qFilter, verdictFilter, routineFilter, repeatFilter))
      .orderBy(desc(agentActivity.occurredAt), desc(agentActivity.id))
      .limit(input.limit)
      .offset(input.offset),
    // One pass: each status's rows, and, when they are hidden, its routine ones apart.
    db
      .select({
        status: agentActivity.status,
        c: hideRoutine ? sql<number>`count(*) filter (where not ${ROUTINE})` : count(),
        routine: hideRoutine ? sql<number>`count(*) filter (where ${ROUTINE})` : sql<number>`0`,
      })
      .from(agentActivity)
      .leftJoin(vm, joinOn)
      .leftJoin(aiFindingReview, isFindings ? eq(aiFindingReview.activityId, agentActivity.id) : sql`false`)
      .leftJoin(headReview, isFindings ? eq(headReview.activityId, aiFindingReview.repeatOf) : sql`false`)
      .where(and(orgFilter, qFilter, repeatFilter))
      .groupBy(agentActivity.status),
  ]);

  const counts: ActivityCounts = { all: 0, allow: 0, ask: 0, block: 0 };
  let routine = 0;
  for (const r of statusCounts) {
    routine += Number(r.routine);
    const n = Number(r.c);
    counts.all += n;
    const verdict = isNetwork
      ? r.status === "allowed"
        ? "allow"
        : r.status === "asked"
          ? "ask"
          : r.status === "blocked"
            ? "block"
            : null
      : isFindings
        ? (FINDING_SEVERITY_TO_VERDICT[r.status] ?? null)
        : (AUDIT_STATUS_TO_VERDICT[r.status] ?? null);
    if (verdict) counts[verdict] += n;
  }
  const total = input.verdict === "all" ? counts.all : counts[input.verdict];
  const rows = rawRows.map((r) => (isNetwork ? deriveNetworkRow(r) : isFindings ? deriveFindingRow(r) : isConnectors ? deriveConnectorRunRow(r) : isBrain ? deriveBrainRow(r) : isMcp ? deriveMcpRow(r) : deriveAuditRow(r)));
  // Routine rows are allowed ones: only All and Allowed could show them.
  const shownHere = input.verdict === "all" || input.verdict === "allow";
  return { rows, counts, total, ...(isNetwork ? { routine: shownHere ? routine : 0 } : {}) };
}

/** Decisions view: the `event` table (console actions and permission decisions). */
async function listDecisionActivity(
  organizationId: string,
  input: ListActivityInput,
): Promise<ListActivityOutput> {
  // Operator actions (`admin.*`, `vm.snapshot.*`) carry this organization's id so an operator can
  // tell whose box it was. They are not part of this organization's own record of decisions.
  const orgFilter = and(eq(event.organizationId, organizationId), customerVisibleEvents(event.type))!;
  const qPattern = likePattern(input.q);
  const qFilter: SQL | undefined = qPattern
    ? or(
        ilike(event.type, qPattern),
        sql`${event.payload}::text ILIKE ${qPattern}`,
        ilike(vm.name, qPattern),
      )
    : undefined;
  const verdictFilter: SQL | undefined =
    input.verdict !== "all" ? eq(event.type, VERDICT_TO_EVENT_TYPE[input.verdict]) : undefined;

  const rowsWhere = and(orgFilter, qFilter, verdictFilter);
  const countsWhere = and(orgFilter, qFilter);
  const joinOn = sql`${vm.id} = ${event.payload}->>'vmId' AND ${vm.organizationId} = ${event.organizationId}`;

  const countsQuery = qFilter
    ? db
        .select({ type: event.type, c: count() })
        .from(event)
        .leftJoin(vm, joinOn)
        .where(countsWhere)
        .groupBy(event.type)
    : db
        .select({ type: event.type, c: count() })
        .from(event)
        .where(countsWhere)
        .groupBy(event.type);

  const [rawRows, typeCounts] = await Promise.all([
    db
      .select({
        id: event.id,
        type: event.type,
        payload: event.payload,
        createdAt: event.createdAt,
        vmName: vm.name,
      })
      .from(event)
      .leftJoin(vm, joinOn)
      .where(rowsWhere)
      .orderBy(desc(event.createdAt), desc(event.id))
      .limit(input.limit)
      .offset(input.offset),
    countsQuery,
  ]);

  const counts: ActivityCounts = { all: 0, allow: 0, ask: 0, block: 0 };
  for (const r of typeCounts) {
    const n = Number(r.c);
    counts.all += n;
    if (r.type === "permission.approved") counts.allow += n;
    else if (r.type === "permission.created") counts.ask += n;
    else if (r.type === "permission.denied") counts.block += n;
  }

  const total = input.verdict === "all" ? counts.all : counts[input.verdict];

  const rows: ActivityRow[] = rawRows.map((r) =>
    deriveRow({
      id: r.id,
      type: r.type,
      payload: r.payload,
      createdAt: r.createdAt,
      vmName: r.vmName,
    }),
  );

  return { rows, counts, total };
}

const listActivity = authedProcedure
  .input(listActivityInputSchema)
  .handler(async ({ input, context }): Promise<ListActivityOutput> => {
    return runListActivity(context.session.organizationId, input, context.session.memberRole);
  });

/** One AI Log Review finding with its host details, investigation and related data (docs/plans/ai-log-review-agent.md). */
const getFinding = authedProcedure.input(getFindingInput).handler(async ({ input, context }): Promise<FindingDetail> => {
  const f = await getFindingDetail(context.session.organizationId, input.id);
  if (!f) throw new ORPCError("NOT_FOUND", { message: "No such finding in this organization." });
  return f;
});

/** The finding's investigation session: each turn with the model's text, tool calls, searches and the verdict. */
const getFindingSession = authedProcedure.input(getFindingInput).handler(async ({ input, context }): Promise<FindingSession> => {
  const role = context.session.memberRole as MemberRole;
  const s = await getFindingSessionView(context.session.organizationId, input.id, { canAsk: hasPermission(role, "manageFirewall"), canDoctor: hasPermission(role, "manageAgents") });
  if (!s) throw new ORPCError("NOT_FOUND", { message: "No such finding in this organization." });
  return s;
});

/** Ask the investigation a follow-up question; the answer comes into the session within a minute or two. */
const askFinding = authedProcedure.input(askFindingInput).handler(async ({ input, context }) => {
  const canAsk = hasPermission(context.session.memberRole as MemberRole, "manageFirewall");
  if (!canAsk) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can ask the investigation more." });
  return askFindingQuestion(context.session.organizationId, { userId: context.session.userId, canAsk }, input.id, input.question, { onlyVmId: input.vmId });
});

/** Start a Doctor session about the finding on its agent (Doctor's code and costs apply). */
const startFindingDoctor = authedProcedure.input(findingDoctorInput).handler(async ({ input, context }) => {
  const f = await getFindingDetail(context.session.organizationId, input.id);
  if (!f) throw new ORPCError("NOT_FOUND", { message: "No such finding in this organization." });
  if (!f.agent) throw new ORPCError("BAD_REQUEST", { message: "This finding names no agent." });
  if (input.vmId && f.agent.id !== input.vmId) throw new ORPCError("BAD_REQUEST", { message: "This finding is about another agent." });
  // An agent never sends a question: the agents' MCP neither offers it nor carries it in a request
  // (`personOnly` in activity.tools.ts), and agents cannot call console procedures (lib/orpc.ts).
  const { runDoctorStart } = await import("@/app/(doctor)/lib/doctor.server");
  const { sessionId } = await runDoctorStart(
    context.session.organizationId,
    { userId: context.session.userId, memberRole: context.session.memberRole ?? "" },
    { vmId: f.agent.id, cli: input.cli, credentialId: input.credentialId, model: input.model, finding: input.id, ...(input.question ? { question: input.question } : {}), ...(input.notesFingerprint ? { notesFingerprint: input.notesFingerprint } : {}) },
  );
  // The code's change is the session (`change_confirm` area "doctor").
  return { sessionId, changeId: sessionId };
});

/** What the Ask Doctor dialog names before the code is sent: the notes' size and fingerprint. */
const findingDoctorPreview = authedProcedure.input(getFindingInput).handler(async ({ input, context }) => {
  if (!hasPermission(context.session.memberRole as MemberRole, "manageAgents")) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can start Doctor." });
  const { findingDoctorPreview: preview } = await import("@/app/(mitm)/lib/log-review-session.server");
  return preview(context.session.organizationId, input.id);
});

export const activityRouter = {
  listActivity,
  getFinding,
  getFindingSession,
  askFinding,
  startFindingDoctor,
  findingDoctorPreview,
};
