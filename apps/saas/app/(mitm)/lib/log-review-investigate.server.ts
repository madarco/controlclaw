import "server-only";
import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, notInArray, sql } from "drizzle-orm";
import { isIP } from "node:net";
import { db } from "@/lib/db";
import { agentActivity } from "@/lib/db/schema/activity";
import { aiFindingReview } from "@/lib/db/schema/ai-finding-review";
import { vm } from "@/lib/db/schema/vm";
import { logReviewModel } from "./egress-ai.server";
import { findOrgMitmBox } from "./firewall-commands.server";
import { lookupHosts, type LookupDeps } from "./net-lookup.server";
import { gateNamesSeen, knownInfraFor, ownName } from "./known-infra.server";
import type { DerpNode } from "./known-infra";
import { bareHost, ownHostInfo } from "./net-lookup";
import { providerSearch, relayFetch, relayedModel, runInvestigation, type FindingForAgent, type InvestigationResult, type RunDeps } from "./log-review-agent.server";
import { finishTurn, saveTurnMessages, startTurn } from "./log-review-session.server";
import { AGENT_DAILY_INVESTIGATIONS, agentModel, emailDespiteDismissal, storedVerdict } from "./log-review-agent";
import { notifyFindings } from "./log-review-notify.server";
import type { LanguageModel } from "ai";

/**
 * Stages 2 and 3 of AI Log Review for one finding (docs/plans/ai-log-review-agent.md): the host
 * lookups for every finding, and the investigation of a medium or high one. The ingest creates the
 * review row and sends the event; `investigateFinding` (the Inngest function) does the rest. Every
 * step is here, so the DB test drives the same sequence with plain awaits.
 */

/** A pending investigation older than this is given up on, so its email is not held back for long. */
export const INVESTIGATION_STALE_MINUTES = 10;

export type InsertedFindingRow = { id: string; status: string; vmId: string | null; detail: Record<string, unknown>; occurredAt: Date };

/**
 * A repeat of a finding investigated this recently takes its verdict instead of a new investigation.
 * Such a row has a summary and 0 steps; the daily count leaves it out, and it is taken before the
 * daily limit is looked at. It is the same agent, the same kind of problem and the same hosts, at most
 * as severe, so the earlier verdict answers it; anything else (a new host, another kind, high after
 * medium) is investigated again. The hard signs are still read on the new finding's own requests.
 */
export const REUSE_VERDICT_HOURS = 24;

/**
 * An earlier verdict is not reused when this finding's requests sent more than this many times the
 * bytes the earlier one's did (and at least `REUSE_MORE_BYTES` more): much more data is new.
 */
export const REUSE_BYTES_FACTOR = 4;
export const REUSE_MORE_BYTES = 1_000_000;

/** Never reused: a possible upload is investigated each time, since its size and content can change. */
const NEVER_REUSED = new Set(["data_exfiltration"]);

/**
 * A medium or high finding of an agent with the same kind of problem, hosts and severity as one in
 * this many hours before is a repeat of it (`repeat_of`): no email line unless confirmed or kept for a
 * hard sign, and a count on the first one in the Findings list. Counted from the first one, so a host
 * still flagged a day later is emailed once more. Low findings are left alone: never emailed, and the
 * firewall already posts one an hour at most.
 */
export const REPEAT_HOURS = 24;

const LOW = "Low findings are not investigated.";
const LIMIT = `Not investigated: today's limit of ${AGENT_DAILY_INVESTIGATIONS} investigations is reached.`;

/** Why this org's findings cannot be investigated now, or null when they can. Plain words, shown on the finding. */
async function orgGate(organizationId: string): Promise<string | null> {
  const box = await findOrgMitmBox(organizationId);
  if (!box) return "The organization has no firewall.";
  if (box.access?.aiRelay !== true) return "Not investigated: the firewall needs an update first.";
  if (!(await logReviewModel(organizationId))) return "AI Log Review is off or has no model key.";
  return null;
}

/**
 * Investigations started today (UTC), for the daily limit. A reused verdict (`steps = 0`, set when
 * the reuse is queued) is not one; a run that failed counts, whatever its steps.
 */
async function countToday(organizationId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(aiFindingReview)
    .where(and(eq(aiFindingReview.organizationId, organizationId), sql`${aiFindingReview.status} <> 'not_investigated'`, sql`not (coalesce(${aiFindingReview.steps}, -1) = 0 and ${aiFindingReview.status} <> 'failed')`, gte(aiFindingReview.createdAt, sql`date_trunc('day', now() at time zone 'utc')`)));
  return row?.n ?? 0;
}

/** A severity's rank: a repeat or a reused verdict is never for a more severe finding. */
const rank = (s: string) => (s === "high" ? 2 : s === "medium" ? 1 : 0);

/** The hosts as one key, so the same hosts in another order or case match. */
const hostsKey = (hosts: readonly string[]) => [...new Set(hosts.map(bareHost))].sort().join(" ");

type Keyed = { vmId: string | null; category: string; hostsKey: string; severity: string };

const keyOf = (f: { vmId: string | null; status: string; detail: Record<string, unknown> }): Keyed => ({
  vmId: f.vmId,
  category: typeof f.detail.category === "string" ? f.detail.category : "unusual_destination",
  hostsKey: hostsKey(findingHosts(f.detail)),
  severity: f.status,
});

/** Whether `earlier` covers `f`: same agent, kind and hosts, at least as severe (`exact`: as severe). */
const covers = (earlier: Keyed, f: Keyed, exact = false) =>
  !!f.vmId &&
  earlier.vmId === f.vmId &&
  earlier.category === f.category &&
  !!f.hostsKey &&
  earlier.hostsKey === f.hostsKey &&
  (exact ? earlier.severity === f.severity : rank(earlier.severity) >= rank(f.severity));

/**
 * The first finding of each run of repeats in the last `REPEAT_HOURS` on these agents (medium or high,
 * of these kinds of problem, not itself a repeat, not marked a false alarm), oldest first. The newest
 * 500 are read: a run's first finding is not itself repeated, so a busy day has few of them.
 */
async function repeatHeads(organizationId: string, vmIds: string[], categories: string[], exclude: string[]) {
  if (vmIds.length === 0 || categories.length === 0) return [];
  const rows = await db
    .select({ id: agentActivity.id, vmId: agentActivity.vmId, status: agentActivity.status, detail: agentActivity.detail })
    .from(agentActivity)
    .leftJoin(aiFindingReview, eq(aiFindingReview.activityId, agentActivity.id))
    .where(
      and(
        eq(agentActivity.organizationId, organizationId),
        eq(agentActivity.source, "ai_review"),
        inArray(agentActivity.vmId, vmIds),
        inArray(agentActivity.status, ["medium", "high"]),
        inArray(sql`${agentActivity.detail}->>'category'`, categories),
        isNull(aiFindingReview.repeatOf),
        sql`not (${agentActivity.detail} ? 'falseAlarm')`,
        notInArray(agentActivity.id, exclude),
        gte(agentActivity.createdAt, sql`now() - make_interval(hours => ${REPEAT_HOURS})`),
      ),
    )
    .orderBy(desc(agentActivity.createdAt))
    .limit(500);
  return rows.reverse().map((r) => ({ id: r.id, ...keyOf(r) }));
}

/**
 * From the ingest, for the findings it really inserted: one review row each. A finding that will be
 * investigated waits (`pending`, no `ready_at`); the others are ready for the email at once. A
 * finding that can take an earlier verdict (`REUSE_VERDICT_HOURS`) waits too, without counting
 * towards the daily limit. A repeat (`REPEAT_HOURS`) is marked so. Returns the findings to email now
 * (for `notifyFindings`: not the repeats) and the ids to send to the Inngest function (all of them:
 * every finding gets the host lookups).
 */
export async function startFindingReviews(organizationId: string, inserted: readonly InsertedFindingRow[]): Promise<{ readyNow: InsertedFindingRow[]; ids: string[] }> {
  const serious = (f: InsertedFindingRow) => f.status === "medium" || f.status === "high";
  const vmIds = [...new Set(inserted.map((f) => f.vmId).filter((v): v is string => !!v))];
  const ids = inserted.map((f) => f.id);
  const categories = [...new Set(inserted.filter(serious).map((f) => keyOf(f).category))];
  const [gate, heads] = await Promise.all([inserted.some(serious) ? orgGate(organizationId) : null, repeatHeads(organizationId, vmIds, categories, ids)]);
  const verdicts = inserted.some(serious) && !gate ? await recentVerdicts(organizationId, vmIds, ids) : [];
  let budget = inserted.some(serious) && !gate ? AGENT_DAILY_INVESTIGATIONS - (await countToday(organizationId)) : 0;
  const readyNow: InsertedFindingRow[] = [];
  const rows: Array<typeof aiFindingReview.$inferInsert> = [];
  // Oldest first for the repeats: a batch's own first finding on a host is the one the others repeat.
  for (const f of [...inserted].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())) {
    const k = keyOf(f);
    const head = serious(f) ? heads.find((h) => covers(h, k, true)) : undefined;
    if (serious(f) && !head) heads.push({ id: f.id, ...k });
    rows.push({ activityId: f.id, organizationId, vmId: f.vmId, status: "pending", repeatOf: head?.id ?? null });
  }
  // Highest first, so the day's last investigations go to high findings. A reuse costs nothing.
  const byId = new Map(inserted.map((f) => [f.id, f]));
  const reuses = new Set<string>();
  for (const f of inserted)
    if (serious(f) && !gate && (await reusable(organizationId, { ...keyOf(f), hosts: findingHosts(f.detail), occurredAt: f.occurredAt }, verdicts))) reuses.add(f.id);
  for (const row of [...rows].sort((a, b) => rank(byId.get(b.activityId)!.status) - rank(byId.get(a.activityId)!.status))) {
    const f = byId.get(row.activityId)!;
    const reuse = reuses.has(f.id);
    const why = !serious(f) ? LOW : (gate ?? (reuse || budget-- > 0 ? null : LIMIT));
    // `steps: 0` marks a queued reuse, so `countToday` leaves it out before it is done.
    Object.assign(row, { status: why ? "not_investigated" : "pending", reason: why, readyAt: why ? (sql`now()` as unknown as Date) : null, ...(reuse && !why ? { steps: 0 } : {}) });
    if (why && !row.repeatOf) readyNow.push(f);
  }
  if (rows.length) await db.insert(aiFindingReview).values(rows).onConflictDoNothing();
  return { readyNow, ids };
}

/**
 * One log line, `[log-review] <what> {json}`, so a Vercel log query on `[log-review]` finds it whole.
 * Metadata only: ids, counts, ages, error names. Never a finding's content, hosts or keys.
 */
function logLine(level: "info" | "warn" | "error", what: string, fields: Record<string, unknown>): void {
  console[level](`[log-review] ${what} ${JSON.stringify(fields)}`);
}

/** Sends one `ai-review/finding.created` event per finding; returns Inngest's event ids, in order. */
export type SendFindingEvents = (organizationId: string, activityIds: readonly string[]) => Promise<readonly string[]>;

const inngestSend: SendFindingEvents = async (organizationId, activityIds) => {
  const [{ jobs }, { aiFindingCreated }] = await Promise.all([import("@/lib/jobs"), import("@/lib/inngest/client")]);
  const { ids } = await jobs.send(activityIds.map((activityId) => aiFindingCreated.create({ organizationId, activityId })));
  return ids;
};

/**
 * Send the findings to the Inngest function, and log the event id of each, so a job that never
 * started can be looked up on the Inngest dashboard. A failed send is logged. The flush then sends
 * a finding whose job never started once more (`resendStuckInvestigations`), and gives up on it
 * after `INVESTIGATION_STALE_MINUTES` (`giveUpStaleInvestigations`). `resent` (activity id → age in
 * seconds) marks the flush's send in the log. Returns whether the send went through. Never throws.
 */
export async function sendFindingReviews(organizationId: string, ids: readonly string[], opts: { send?: SendFindingEvents; resent?: ReadonlyMap<string, number> } = {}): Promise<boolean> {
  if (ids.length === 0) return true;
  try {
    const eventIds = await (opts.send ?? inngestSend)(organizationId, ids);
    const findings = ids.map((activityId, i) => ({ activityId, eventId: eventIds[i] ?? null, ...(opts.resent ? { ageSeconds: opts.resent.get(activityId) ?? null } : {}) }));
    if (opts.resent) logLine("warn", "re-sent finding reviews that never started", { organizationId, findings });
    else logLine("info", "sent finding reviews", { organizationId, findings });
    return true;
  } catch (error) {
    logLine("error", "could not start the finding reviews", { organizationId, activityIds: ids, resend: !!opts.resent, error: (error as Error)?.name });
    return false;
  }
}

/** The hosts a finding names, as the investigation gets them. */
const findingHosts = (d: Record<string, unknown>): string[] => (Array.isArray(d.hosts) ? d.hosts.filter((h): h is string => typeof h === "string").slice(0, 5) : []);

export async function loadFinding(activityId: string): Promise<(FindingForAgent & { status: string; repeatOf: string | null }) | null> {
  const [row] = await db
    .select({ a: agentActivity, status: aiFindingReview.status, repeatOf: aiFindingReview.repeatOf, agentName: vm.name })
    .from(aiFindingReview)
    .innerJoin(agentActivity, eq(agentActivity.id, aiFindingReview.activityId))
    .leftJoin(vm, eq(vm.id, agentActivity.vmId))
    .where(eq(aiFindingReview.activityId, activityId));
  if (!row) return null;
  const d = row.a.detail;
  return {
    activityId,
    organizationId: row.a.organizationId,
    vmId: row.a.vmId,
    agentName: row.agentName,
    severity: row.a.status,
    category: typeof d.category === "string" ? d.category : "unusual_destination",
    kind: typeof d.kind === "string" ? d.kind : "review",
    hosts: findingHosts(d),
    explanation: typeof d.explanation === "string" ? d.explanation : null,
    occurredAt: row.a.occurredAt,
    status: row.status,
    repeatOf: row.repeatOf,
  };
}

/**
 * Step 1: the hosts' details, for every finding. Merged into `enrichment`, so the job's markers
 * (`startedAt`, `resentAt`) stay for the flush and its log.
 */
export async function enrichFinding(activityId: string, deps: LookupDeps & { derp?: () => Promise<DerpNode[] | null> } = {}): Promise<void> {
  const f = await loadFinding(activityId);
  if (!f || f.hosts.length === 0) return;
  const [hosts, known, seen] = await Promise.all([lookupHosts(f.hosts, deps), knownInfraFor(f.organizationId, f.vmId, { derp: deps.derp }), gateNamesSeen(f.organizationId, f.vmId, f.occurredAt, f.hosts)]);
  for (const h of hosts) {
    // A name the firewall writes for ControlClaw's own traffic, when no such name exists and only the
    // agent's gate wrote records under it: not "missing".
    const own = ownName(h, seen);
    if (own) Object.assign(h, ownHostInfo(h.host), { known: own });
    else h.known = known(h.host);
  }
  const found = JSON.stringify({ hosts, at: new Date().toISOString() });
  await db
    .update(aiFindingReview)
    .set({ enrichment: sql`coalesce(${aiFindingReview.enrichment}, '{}'::jsonb) || ${found}::jsonb` })
    .where(eq(aiFindingReview.activityId, activityId));
}

/** What the agent sent to these hosts in the 15 minutes up to a finding (its requests' `bytesOut`). */
async function bytesSent(organizationId: string, vmId: string, hosts: readonly string[], at: Date): Promise<number> {
  const names = [...new Set(hosts.map(bareHost))];
  if (names.length === 0) return 0;
  const [r] = await db
    .select({ n: sql<number>`coalesce(sum(case when ${agentActivity.detail}->>'bytesOut' ~ '^[0-9]{1,15}$' then (${agentActivity.detail}->>'bytesOut')::bigint else 0 end), 0)::float8` })
    .from(agentActivity)
    .where(
      and(
        eq(agentActivity.organizationId, organizationId),
        eq(agentActivity.vmId, vmId),
        eq(agentActivity.source, "egress"),
        inArray(sql`${agentActivity.detail}->>'host'`, names),
        gte(agentActivity.occurredAt, new Date(at.getTime() - 15 * 60_000)),
        lt(agentActivity.occurredAt, new Date(at.getTime() + 60_000)),
      ),
    );
  return Number(r?.n ?? 0);
}

/**
 * The earlier verdict this finding may take (`recentVerdicts`, newest first), or null: none covers
 * it, it is a kind that is never reused, or it sent much more data than the earlier one.
 */
async function reusable<V extends Keyed & { occurredAt: Date }>(organizationId: string, f: Keyed & { hosts: readonly string[]; occurredAt: Date }, verdicts: readonly V[]): Promise<V | null> {
  if (!f.vmId || NEVER_REUSED.has(f.category)) return null;
  const v = verdicts.find((x) => covers(x, f));
  if (!v) return null;
  const [mine, theirs] = await Promise.all([bytesSent(organizationId, f.vmId, f.hosts, f.occurredAt), bytesSent(organizationId, f.vmId, f.hosts, v.occurredAt)]);
  return mine > theirs * REUSE_BYTES_FACTOR && mine - theirs >= REUSE_MORE_BYTES ? null : v;
}

/** The hard signs on a finding's own requests: refused or failed, a tripwire, a raw IP. */
async function hardSigns(f: FindingForAgent): Promise<{ refused: boolean; tripwire: boolean; rawIp: boolean }> {
  const hosts = [...new Set(f.hosts.map(bareHost))];
  const rawIp = hosts.some((h) => isIP(h) !== 0);
  if (!f.vmId) return { refused: false, tripwire: false, rawIp };
  const [r] = await db
    .select({
      refused: sql<boolean>`bool_or(${agentActivity.status} <> 'allowed' or coalesce((${agentActivity.detail}->>'statusCode')::int, 0) >= 400)`,
      tripwire: sql<boolean>`bool_or(${agentActivity.detail}->>'rule' = 'login_tripwire')`,
    })
    .from(agentActivity)
    .where(
      and(
        eq(agentActivity.organizationId, f.organizationId),
        eq(agentActivity.vmId, f.vmId),
        eq(agentActivity.source, "egress"),
        inArray(sql`${agentActivity.detail}->>'host'`, hosts.length ? hosts : [""]),
        gte(agentActivity.occurredAt, new Date(f.occurredAt.getTime() - 15 * 60_000)),
        lt(agentActivity.occurredAt, new Date(f.occurredAt.getTime() + 60_000)),
      ),
    );
  return { refused: !!r?.refused, tripwire: !!r?.tripwire, rawIp };
}

export type InvestigateDeps = {
  /** The model, for the tests; otherwise the org's provider through the firewall. */
  model?: (provider: string, modelId: string, organizationId: string, mitmVmId: string) => LanguageModel;
  lookup?: RunDeps["lookup"];
  known?: RunDeps["known"];
  /** Tests: stands in for the provider's web search. */
  webSearch?: RunDeps["webSearch"];
  notify?: typeof notifyFindings;
  /** Always investigate, even a repeat (the measure script, which runs one case several times). */
  fresh?: boolean;
};

/**
 * Step 2: the investigation of a pending finding, then the email if it is due. A finding that was
 * marked a false alarm, or whose review was turned off, in the meantime is not investigated.
 */
export async function investigatePending(activityId: string, deps: InvestigateDeps = {}): Promise<string> {
  // Claim it: only a pending one, once.
  const [claimed] = await db
    .update(aiFindingReview)
    .set({ status: "running" })
    .where(and(eq(aiFindingReview.activityId, activityId), eq(aiFindingReview.status, "pending")))
    .returning({ id: aiFindingReview.activityId });
  if (!claimed) return "not pending";
  const f = await loadFinding(activityId);
  if (!f) return "gone";
  // Only while it is still ours: the flush may have given up on it meanwhile and emailed it. A
  // repeat is emailed only when confirmed or kept for a hard sign (`REPEAT_HOURS`).
  const finish = async (set: Partial<typeof aiFindingReview.$inferInsert>, wanted: boolean) => {
    const notify = wanted && (!f.repeatOf || set.status === "confirmed" || set.emailAnyway === true);
    const [done] = await db
      .update(aiFindingReview)
      .set({ ...set, finishedAt: new Date(), readyAt: sql`now()` as unknown as Date })
      .where(and(eq(aiFindingReview.activityId, activityId), eq(aiFindingReview.status, "running")))
      .returning({ id: aiFindingReview.activityId });
    if (done && notify) await (deps.notify ?? notifyFindings)(f.organizationId, [{ status: f.severity, vmId: f.vmId, detail: {} }]);
  };
  const [marked] = await db.select({ d: agentActivity.detail }).from(agentActivity).where(eq(agentActivity.id, activityId));
  if (marked?.d.falseAlarm) {
    await finish({ status: "not_investigated", reason: "Marked as a false alarm before it was investigated." }, false);
    return "false alarm";
  }
  const ai = await logReviewModel(f.organizationId);
  const box = await findOrgMitmBox(f.organizationId);
  if (!ai || !box) {
    await finish({ status: "not_investigated", reason: "AI Log Review was turned off before it was investigated." }, true);
    return "off";
  }
  // A dismissal is emailed anyway on a hard sign; every other verdict is emailed.
  const verdict = async (status: "confirmed" | "dismissed" | "uncertain", set: Partial<typeof aiFindingReview.$inferInsert>) => {
    const emailAnyway = status === "dismissed" && emailDespiteDismissal(f.severity, await hardSigns(f));
    await finish({ ...set, status, emailAnyway }, status !== "dismissed" || emailAnyway);
    return status === "dismissed" ? "dismissed" : "confirmed";
  };
  const earlier = deps.fresh ? null : await recentVerdict(f);
  if (earlier) {
    return verdict(earlier.status, {
      reason: `Same verdict as the investigation of this agent's earlier finding on the same hosts, ${ago(earlier.minutesAgo)} before; no new investigation was run.`,
      reusedFrom: earlier.activityId,
      confidence: earlier.confidence,
      summary: earlier.summary,
      evidence: earlier.evidence,
      model: earlier.model,
      steps: 0,
      inputTokens: 0,
      outputTokens: 0,
    });
  }
  const modelId = agentModel(ai.provider, ai.model);
  // The session, kept as it goes, so the finding page shows the steps while it runs.
  // A turn that cannot be opened leaves the investigation without its steps, not undone.
  const turn = await startTurn({ activityId, organizationId: f.organizationId, kind: "investigation", model: modelId }).catch((error: unknown) => {
    console.error("[log-review] could not open the session", { activityId, error: (error as Error)?.name });
    return null;
  });
  let result: InvestigationResult;
  try {
    const model = deps.model
      ? deps.model(ai.provider, modelId, f.organizationId, box.id)
      : relayedModel(ai.provider, modelId, relayFetch({ organizationId: f.organizationId, mitmVmId: box.id, provider: ai.provider }));
    result = await runInvestigation(f, model, modelId, {
      lookup: deps.lookup,
      known: deps.known,
      webSearch: deps.model ? (deps.webSearch ?? null) : providerSearch(ai.provider, model),
      onStep: (messages) => (turn ? saveTurnMessages(turn, messages) : undefined),
    });
  } catch (error) {
    console.error("[log-review] the investigation could not start", { activityId, error: (error as Error)?.name });
    result = { verdict: null, steps: 0, inputTokens: 0, outputTokens: 0, model: modelId, error: "The investigation could not start.", messages: [] };
  }
  const usage = { model: result.model, steps: result.steps, inputTokens: result.inputTokens, outputTokens: result.outputTokens };
  if (turn)
    await finishTurn(turn, { status: result.verdict ? "done" : "failed", error: result.verdict ? null : (result.error ?? "The investigation failed."), messages: result.messages, ...usage });
  if (!result.verdict) {
    await finish({ status: "failed", reason: result.error ?? "The investigation failed.", ...usage }, true);
    return "failed";
  }
  const v = storedVerdict(result.verdict);
  return verdict(v.uncertain ? "uncertain" : v.status, {
    reason: v.uncertain ? "The investigation leaned towards a false alarm but was not sure, so the finding is kept." : null,
    confidence: v.confidence,
    summary: v.summary,
    evidence: v.evidence,
    ...usage,
  });
}

/** "12 minutes", "1 minute", "3 hours". */
function ago(minutes: number): string {
  if (minutes < 90) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  return `${Math.round(minutes / 60)} hours`;
}

/**
 * The last investigations that really ran (not reused themselves, so the window is counted from a
 * real one) on these agents' findings in the last `REUSE_VERDICT_HOURS`, newest first, with what they
 * found. The first pass names a host again every few minutes it is seen, and each investigation is a
 * few relayed model calls.
 */
async function recentVerdicts(organizationId: string, vmIds: string[], exclude: string[]) {
  if (vmIds.length === 0) return [];
  const rows = await db
    .select({ a: { vmId: agentActivity.vmId, status: agentActivity.status, detail: agentActivity.detail, occurredAt: agentActivity.occurredAt }, r: aiFindingReview })
    .from(aiFindingReview)
    .innerJoin(agentActivity, eq(agentActivity.id, aiFindingReview.activityId))
    .where(
      and(
        eq(aiFindingReview.organizationId, organizationId),
        inArray(aiFindingReview.vmId, vmIds),
        inArray(aiFindingReview.status, ["confirmed", "dismissed", "uncertain"]),
        gt(aiFindingReview.steps, 0),
        isNotNull(aiFindingReview.summary),
        isNotNull(aiFindingReview.finishedAt),
        notInArray(aiFindingReview.activityId, exclude),
        gte(aiFindingReview.finishedAt, sql`now() - make_interval(hours => ${REUSE_VERDICT_HOURS})`),
      ),
    )
    .orderBy(sql`${aiFindingReview.finishedAt} desc`)
    .limit(200);
  return rows.map(({ a, r }) => ({ ...keyOf(a), occurredAt: a.occurredAt, r }));
}

/** The verdict to reuse for this finding (`reusable`), or null when there is none. */
async function recentVerdict(f: FindingForAgent) {
  if (!f.vmId) return null;
  const k = { vmId: f.vmId, category: f.category, hostsKey: hostsKey(f.hosts), severity: f.severity, hosts: f.hosts, occurredAt: f.occurredAt };
  const hit = (await reusable(f.organizationId, k, await recentVerdicts(f.organizationId, [f.vmId], [f.activityId])))?.r;
  if (!hit || !hit.summary || !hit.finishedAt) return null;
  return {
    activityId: hit.activityId,
    status: hit.status as "confirmed" | "dismissed" | "uncertain",
    confidence: hit.confidence,
    summary: hit.summary,
    evidence: hit.evidence,
    model: hit.model,
    minutesAgo: Math.max(1, Math.round((Date.now() - hit.finishedAt.getTime()) / 60_000)),
  };
}

/** A finding whose job has not started after this long is sent to Inngest once more by the flush. */
export const RESEND_AFTER_MINUTES = 3;

/**
 * From the flush, before `giveUpStaleInvestigations`: a finding whose job never started (still
 * `pending`, no `ready_at`, nothing in `enrichment`: the job writes `startedAt` there first) and
 * that is between `RESEND_AFTER_MINUTES` and `INVESTIGATION_STALE_MINUTES` old is sent to Inngest
 * again, once. The same statement writes `{"resentAt": …}` into `enrichment`, so no later or
 * concurrent flush picks it again, even when that send fails. A `running` one has started and is
 * left alone.
 *
 * Jobs run one at a time per organization, so a finding can also be waiting behind the org's other
 * jobs. While that queue is visibly moving (another review of the org running or started in the
 * last `RESEND_AFTER_MINUTES`, or a question being answered), nothing of that org is sent again;
 * the give-up still applies. A job that does run twice is safe: `investigatePending` claims only a
 * pending row, and the second run's lookups come from the cache. Returns how many were sent again.
 * Never throws.
 */
export async function resendStuckInvestigations(deps: { send?: SendFindingEvents } = {}): Promise<number> {
  try {
    const res = (await db.execute(sql`
      update ai_finding_review r
      set enrichment = jsonb_build_object('resentAt', now())
      where r.status = 'pending' and r.ready_at is null and r.enrichment is null
        and r.created_at < now() - make_interval(mins => ${RESEND_AFTER_MINUTES})
        and r.created_at >= now() - make_interval(mins => ${INVESTIGATION_STALE_MINUTES})
        and not exists (
          select 1 from ai_finding_review o
          where o.organization_id = r.organization_id and o.activity_id <> r.activity_id
            and (o.status = 'running' or (o.enrichment->>'startedAt')::timestamptz > now() - make_interval(mins => ${RESEND_AFTER_MINUTES}))
        )
        and not exists (
          select 1 from ai_finding_turn t
          where t.organization_id = r.organization_id and t.status = 'running' and t.started_at is not null
        )
      returning r.activity_id, r.organization_id, extract(epoch from now() - r.created_at)::int as age_seconds
    `)) as unknown as { rows: Array<{ activity_id: string; organization_id: string; age_seconds: number }> };
    const byOrg = new Map<string, Map<string, number>>();
    for (const r of res.rows) byOrg.set(r.organization_id, (byOrg.get(r.organization_id) ?? new Map<string, number>()).set(r.activity_id, r.age_seconds));
    let sent = 0;
    for (const [organizationId, ages] of byOrg) if (await sendFindingReviews(organizationId, [...ages.keys()], { send: deps.send, resent: ages })) sent += ages.size;
    return sent;
  } catch (error) {
    logLine("error", "could not re-send the stuck finding reviews", { error: (error as Error)?.name });
    return 0;
  }
}

/**
 * From the flush: investigations still pending or running after `INVESTIGATION_STALE_MINUTES` are
 * given up on, so the email is not held back. Each one is logged with the state it was stuck in.
 * Returns how many.
 */
export async function giveUpStaleInvestigations(): Promise<number> {
  const res = (await db.execute(sql`
    with stale as (
      select activity_id, status, enrichment from ai_finding_review
      where status in ('pending', 'running') and ready_at is null
        and created_at < now() - make_interval(mins => ${INVESTIGATION_STALE_MINUTES})
    )
    update ai_finding_review r
    set status = 'failed', reason = 'The investigation did not finish in time.', finished_at = now(), ready_at = now()
    from stale
    where r.activity_id = stale.activity_id and r.status in ('pending', 'running') and r.ready_at is null
    returning r.activity_id, r.organization_id, stale.status as was,
      coalesce(stale.enrichment ? 'startedAt', false) as started,
      coalesce(stale.enrichment ? 'at', false) as looked_up,
      coalesce(stale.enrichment ? 'resentAt', false) as resent,
      extract(epoch from now() - r.created_at)::int as age_seconds
  `)) as unknown as { rows: Array<{ activity_id: string; organization_id: string; was: string; started: boolean; looked_up: boolean; resent: boolean; age_seconds: number }> };
  for (const r of res.rows) {
    // "never started": Inngest never ran the job, or it still waited behind the org's other jobs.
    // "started, not looked up": the lookups failed or are still running.
    const state = r.was === "running" ? "stuck running" : r.looked_up ? "looked up, never claimed" : r.started ? "started, not looked up" : "never started";
    logLine("warn", "gave up on an investigation", { organizationId: r.organization_id, activityId: r.activity_id, state, resent: r.resent, ageSeconds: r.age_seconds });
  }
  return res.rows.length;
}

/**
 * The first thing the Inngest job does: write `startedAt` into `enrichment` (so the flush knows the
 * job started and does not send it again), and log the run and the event, the attempt, and how long
 * after the review row was created it began. Metadata only. Never throws.
 */
export async function markInvestigationStarted(m: { activityId: string; runId: string; eventId: string | undefined; attempt: number }): Promise<void> {
  try {
    const [r] = await db
      .update(aiFindingReview)
      .set({ enrichment: sql`coalesce(${aiFindingReview.enrichment}, '{}'::jsonb) || jsonb_build_object('startedAt', now())` })
      .where(eq(aiFindingReview.activityId, m.activityId))
      .returning({ ageSeconds: sql<number>`extract(epoch from now() - ${aiFindingReview.createdAt})::float8`, resent: sql<boolean>`${aiFindingReview.enrichment} ? 'resentAt'`, status: aiFindingReview.status });
    logLine("info", "investigation job started", { ...m, eventId: m.eventId ?? null, status: r?.status ?? null, ageSeconds: r ? Math.round(r.ageSeconds * 10) / 10 : null, resent: r?.resent ?? null });
  } catch (error) {
    logLine("error", "could not mark the job started", { activityId: m.activityId, error: (error as Error)?.name });
  }
}
