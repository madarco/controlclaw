import "server-only";
import { createHash } from "node:crypto";
import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import type { LanguageModel, ModelMessage } from "ai";
import { cuid, db } from "@/lib/db";
import { user } from "@/lib/db/schema/auth";
import { aiFindingReview, aiFindingTurn } from "@/lib/db/schema/ai-finding-review";
import { agentActivity } from "@/lib/db/schema/activity";
import { doctorSession } from "@/lib/db/schema/doctor";
import { vm } from "@/lib/db/schema/vm";
import { findOrgMitmBox } from "./firewall-commands.server";
import { doctorSessionExpired } from "@/app/(doctor)/lib/doctor.schema";
import { logReviewModel } from "./egress-ai.server";
import { providerSearch, relayFetch, relayedModel, runFollowUp, type RunDeps } from "./log-review-agent.server";
import { agentModel } from "./log-review-agent";
import {
  DOCTOR_NOTES_MAX,
  QUESTIONS_PER_DAY,
  QUESTIONS_PER_FINDING,
  QUESTION_MAX,
  cleanLikeFirewall,
  countsTowardLimits,
  forOneAgent,
  keptMessages,
  labelledTurn,
  questionLimitReached,
  sessionItems,
  sessionNotes,
  type FindingSession,
  type SessionTurn,
} from "./log-review-session";

/**
 * A finding's investigation session (docs/plans/finding-investigation-chat.md): its turns in
 * `ai_finding_turn`, the session as the finding page and `ai_finding_session` read it, and a person's
 * follow-up question, answered by the Inngest function `ai-review-answer-question`.
 */

/** A turn still running this long after it began is given up on (the flush's sweep). */
export const TURN_STALE_MINUTES = 10;
/** A question still waiting to begin after this long is given up on: the organization's queue is stuck. */
export const QUEUED_STALE_MINUTES = 60;

type Exec = Pick<typeof db, "insert" | "select" | "execute">;

/** Open a turn, as the next one of the finding's session. An investigation begins at once; a question when its function runs. */
export async function startTurn(
  t: { activityId: string; organizationId: string; kind: "investigation" | "question"; question?: string; askedBy?: string | null; askedByVmId?: string | null; model?: string | null },
  exec: Exec = db,
): Promise<string> {
  const id = cuid();
  await exec.insert(aiFindingTurn).values({
    id,
    activityId: t.activityId,
    organizationId: t.organizationId,
    seq: sql`(select coalesce(max(${aiFindingTurn.seq}) + 1, 0) from ${aiFindingTurn} where ${aiFindingTurn.activityId} = ${t.activityId})` as unknown as number,
    kind: t.kind,
    question: t.question ?? null,
    askedBy: t.askedBy ?? null,
    askedByVmId: t.askedByVmId ?? null,
    status: "running",
    model: t.model ?? null,
    startedAt: t.kind === "investigation" ? new Date() : null,
  });
  return id;
}

/** The turn's messages so far, while it runs. Never throws: the session is a record, not the work. */
export async function saveTurnMessages(id: string, messages: readonly ModelMessage[]): Promise<void> {
  await db
    .update(aiFindingTurn)
    .set({ messages: keptMessages(messages) })
    .where(and(eq(aiFindingTurn.id, id), eq(aiFindingTurn.status, "running")))
    .catch((error: unknown) => console.error("[log-review-session] could not save a step", { id, error: (error as Error)?.name }));
}

/** Close a turn with its messages. Never throws. */
export async function finishTurn(
  id: string,
  t: { status: "done" | "failed"; error: string | null; messages: readonly ModelMessage[]; model: string; steps: number; inputTokens: number; outputTokens: number },
): Promise<void> {
  await db
    .update(aiFindingTurn)
    .set({ status: t.status, error: t.error, messages: keptMessages(t.messages), model: t.model, steps: t.steps, inputTokens: t.inputTokens, outputTokens: t.outputTokens, finishedAt: new Date() })
    .where(and(eq(aiFindingTurn.id, id), eq(aiFindingTurn.status, "running")))
    // Never throws: the verdict is written either way, and the sweep closes a turn left running.
    .catch((error: unknown) => console.error("[log-review-session] could not close a turn", { id, error: (error as Error)?.name }));
}

/** The finding row and its review, scoped to the organization (and to one agent for the agents' MCP). */
async function findingRow(organizationId: string, activityId: string, onlyVmId?: string) {
  const [row] = await db
    .select({ id: agentActivity.id, vmId: agentActivity.vmId, detail: agentActivity.detail, r: aiFindingReview })
    .from(agentActivity)
    .leftJoin(aiFindingReview, eq(aiFindingReview.activityId, agentActivity.id))
    .where(and(eq(agentActivity.id, activityId), eq(agentActivity.organizationId, organizationId), eq(agentActivity.source, "ai_review")));
  if (!row || (onlyVmId && row.vmId !== onlyVmId)) return null;
  return row;
}

type Row = NonNullable<Awaited<ReturnType<typeof findingRow>>>;
type Box = Awaited<ReturnType<typeof findOrgMitmBox>>;

/** The firewall's `doctor/finding.rs` takes these hosts, and at most 5. */
const DOCTOR_HOST = /^[A-Za-z0-9._:\-[\]]{1,253}$/;
const doctorHosts = (detail: Record<string, unknown>): string[] =>
  (Array.isArray(detail.hosts) ? detail.hosts : []).filter((h): h is string => typeof h === "string" && DOCTOR_HOST.test(h)).slice(0, 5);

/** `countsTowardLimits` in SQL. */
const counted: SQL = and(eq(aiFindingTurn.kind, "question"), or(ne(aiFindingTurn.status, "failed"), isNotNull(aiFindingTurn.startedAt)))!;

/** Questions asked today (UTC) in the organization. */
async function questionsToday(organizationId: string, exec: Exec = db): Promise<number> {
  const [row] = await exec
    .select({ n: sql<number>`count(*)::int` })
    .from(aiFindingTurn)
    .where(and(eq(aiFindingTurn.organizationId, organizationId), counted, gte(aiFindingTurn.createdAt, sql`date_trunc('day', now() at time zone 'utc')`)));
  return row?.n ?? 0;
}

/** Why the organization's investigations cannot use the model now, or null. */
async function modelGate(organizationId: string, box: Box): Promise<string | null> {
  if (!box) return "The organization has no firewall.";
  if (box.access?.aiRelay !== true) return "The firewall needs an update first.";
  if (!(await logReviewModel(organizationId))) return "AI Log Review is off or has no model key.";
  return null;
}

/**
 * The session of one finding, null when it is not the organization's. `canAsk`: the reader may ask a
 * follow-up (owners and admins, `manageFirewall`); `canDoctor`: may start Doctor (`manageAgents`,
 * which Doctor itself checks).
 */
export async function getFindingSession(organizationId: string, activityId: string, opts: { canAsk: boolean; canDoctor: boolean; onlyVmId?: string }): Promise<FindingSession | null> {
  const row = await findingRow(organizationId, activityId, opts.onlyVmId);
  if (!row) return null;
  const [turns, box, reusedFrom, doctor, others] = await Promise.all([
    db
      .select({ t: aiFindingTurn, askedBy: user.name })
      .from(aiFindingTurn)
      .leftJoin(user, eq(user.id, aiFindingTurn.askedBy))
      .where(eq(aiFindingTurn.activityId, activityId))
      .orderBy(asc(aiFindingTurn.seq)),
    findOrgMitmBox(organizationId),
    row.r?.reusedFrom ? db.select({ id: agentActivity.id, at: agentActivity.occurredAt }).from(agentActivity).where(eq(agentActivity.id, row.r.reusedFrom)) : Promise.resolve([]),
    row.r?.doctorSessionId
      ? db.query.doctorSession.findFirst({ where: and(eq(doctorSession.id, row.r.doctorSessionId), eq(doctorSession.organizationId, organizationId)), columns: { id: true, state: true, vmId: true, createdAt: true, endsAt: true, codeExpiresAt: true } })
      : Promise.resolve(null),
    opts.onlyVmId ? db.select({ id: vm.id }).from(vm).where(and(eq(vm.organizationId, organizationId), ne(vm.id, opts.onlyVmId))) : Promise.resolve([]),
  ]);
  const all: SessionTurn[] = turns.map(({ t, askedBy }) => ({
    id: t.id,
    seq: t.seq,
    kind: t.kind,
    status: t.status,
    error: t.error,
    question: t.question,
    asker: t.kind !== "question" ? null : t.askedByVmId ? "agent" : "person",
    askedBy: t.kind === "question" ? (askedBy ?? "A former member") : null,
    at: t.createdAt.toISOString(),
    model: t.model,
    steps: t.steps,
    tokens: t.inputTokens != null ? t.inputTokens + (t.outputTokens ?? 0) : null,
    items: sessionItems(t.messages),
  }));
  const view = opts.onlyVmId ? forOneAgent(all, others.map((o) => o.id)) : all;
  const asked = turns.filter(({ t }) => countsTowardLimits({ kind: t.kind, status: t.status, started: t.startedAt != null })).length;
  return {
    status: row.r?.status ?? null,
    turns: view,
    reusedFrom: reusedFrom[0] ? { id: reusedFrom[0].id, at: reusedFrom[0].at.toISOString() } : null,
    askBlocked: await askBlocked(organizationId, row, view, asked, opts.canAsk, box),
    questionsLeft: Math.max(0, QUESTIONS_PER_FINDING - asked),
    // Over by its clock (the Doctor tab ends it when read): not "Enter the code" on a dead proposal.
    doctor: doctor ? { sessionId: doctor.id, state: doctorSessionExpired(doctor) ? (doctor.state === "running" ? "ended" : "failed") : doctor.state, vmId: doctor.vmId, at: doctor.createdAt.toISOString() } : null,
    doctorBlocked: doctorBlocked(row, opts.canDoctor, box),
    doctorQuestion: box?.access?.doctorFindingQuestion === true,
  };
}

async function askBlocked(organizationId: string, row: Row, turns: readonly SessionTurn[], asked: number, canAsk: boolean, box: Box): Promise<string | null> {
  if (!canAsk) return "Only owners and admins can ask the investigation more.";
  // While a turn runs (the page polls then), nothing else is worth a query.
  if (row.r?.status === "pending" || row.r?.status === "running") return "Wait for the investigation to finish.";
  if (turns.some((t) => t.status === "running")) return "Wait for the answer to the last question.";
  if (!turns.some((t) => t.kind === "investigation")) {
    if (row.r?.reusedFrom) return "This finding took the verdict of an earlier one. Ask on that finding.";
    return "This finding has no investigation to continue.";
  }
  return questionLimitReached(asked, asked >= QUESTIONS_PER_FINDING ? 0 : await questionsToday(organizationId)) ?? modelGate(organizationId, box);
}

function doctorBlocked(row: Row, canDoctor: boolean, box: Box): string | null {
  if (!canDoctor) return "Only owners and admins can start Doctor.";
  if (!row.vmId) return "This finding names no agent.";
  if (!doctorHosts(row.detail).length) return "This finding names no single host for Doctor to look for.";
  if (!box) return "The organization has no firewall.";
  if (box.access?.doctorFinding !== true) return "Update the firewall first: its Doctor cannot take a finding yet.";
  return null;
}

/**
 * Ask a follow-up: a new turn, answered by the Inngest function. Returns the turn's id. `onlyVmId` is
 * set when the finding's agent asked (an approved `request_ai_finding_ask`): the question is the
 * agent's words, and `actor` is the person who approved it.
 */
export async function askFindingQuestion(organizationId: string, actor: { userId: string; canAsk: boolean }, activityId: string, rawQuestion: string, opts: { onlyVmId?: string } = {}): Promise<{ turnId: string }> {
  const question = rawQuestion.replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, " ").trim().slice(0, QUESTION_MAX);
  if (!question) throw new ORPCError("BAD_REQUEST", { message: "Write a question first." });
  const session = await getFindingSession(organizationId, activityId, { canAsk: actor.canAsk, canDoctor: false, onlyVmId: opts.onlyVmId });
  if (!session) throw new ORPCError("NOT_FOUND", { message: "No such finding in this organization." });
  if (session.askBlocked) throw new ORPCError("BAD_REQUEST", { message: session.askBlocked });
  const ai = await logReviewModel(organizationId);
  let turnId: string;
  try {
    // The limits counted and the turn added under one lock per organization, so questions asked at
    // the same moment cannot pass them together.
    turnId = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ai-finding-question:${organizationId}`}))`);
      const [onFinding] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(aiFindingTurn)
        .where(and(eq(aiFindingTurn.activityId, activityId), counted));
      const reached = questionLimitReached(onFinding?.n ?? 0, await questionsToday(organizationId, tx));
      if (reached) throw new ORPCError("BAD_REQUEST", { message: reached });
      return startTurn(
        { activityId, organizationId, kind: "question", question, askedBy: actor.userId, askedByVmId: opts.onlyVmId ?? null, model: ai ? agentModel(ai.provider, ai.model) : null },
        tx,
      );
    });
  } catch (cause) {
    if (cause instanceof ORPCError) throw cause;
    // Two questions at once on one finding: the unique (finding, seq) lets one in.
    throw new ORPCError("CONFLICT", { message: "Wait for the answer to the last question.", cause });
  }
  try {
    const [{ jobs }, { aiFindingQuestion }] = await Promise.all([import("@/lib/jobs"), import("@/lib/inngest/client")]);
    await jobs.send(aiFindingQuestion.create({ organizationId, activityId, turnId }));
  } catch (cause) {
    await db.update(aiFindingTurn).set({ status: "failed", error: "The question could not be sent. Try again.", finishedAt: new Date() }).where(eq(aiFindingTurn.id, turnId));
    throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "The question could not be sent. Try again.", cause });
  }
  return { turnId };
}

export type AnswerDeps = {
  model?: (provider: string, modelId: string, organizationId: string, mitmVmId: string) => LanguageModel;
  lookup?: RunDeps["lookup"];
  known?: RunDeps["known"];
  /** Tests: stands in for the provider's web search. */
  webSearch?: RunDeps["webSearch"];
};

/** From the Inngest function: answer one question turn. Returns how it ended. */
export async function answerFindingQuestion(turnId: string, deps: AnswerDeps = {}): Promise<string> {
  const turn = await db.query.aiFindingTurn.findFirst({ where: eq(aiFindingTurn.id, turnId) });
  if (!turn || turn.status !== "running" || turn.kind !== "question" || !turn.question) return "not running";
  const fail = async (error: string, extra: Partial<typeof aiFindingTurn.$inferInsert> = {}) => {
    await db.update(aiFindingTurn).set({ status: "failed", error, finishedAt: new Date(), ...extra }).where(and(eq(aiFindingTurn.id, turnId), eq(aiFindingTurn.status, "running")));
    return "failed";
  };
  const { loadFinding } = await import("./log-review-investigate.server");
  const f = await loadFinding(turn.activityId);
  if (!f) return fail("The finding is gone.");
  const ai = await logReviewModel(f.organizationId);
  const box = await findOrgMitmBox(f.organizationId);
  if (!ai || !box || box.access?.aiRelay !== true) return fail("AI Log Review is off, has no model key, or the firewall needs an update.");
  // The investigation, even one that failed (it holds the finding), and the questions that were answered.
  // A failed question would leave two questions in a row; a call cut off is closed by `closeVerdictCalls`.
  const earlier = await db
    .select({ kind: aiFindingTurn.kind, status: aiFindingTurn.status, messages: aiFindingTurn.messages, askedByVmId: aiFindingTurn.askedByVmId })
    .from(aiFindingTurn)
    .where(and(eq(aiFindingTurn.activityId, turn.activityId), lt(aiFindingTurn.seq, turn.seq), inArray(aiFindingTurn.status, ["done", "failed"])))
    .orderBy(asc(aiFindingTurn.seq));
  // An agent's earlier question is replayed labelled as the agent's words.
  const history = earlier
    .filter((t) => t.status === "done" || t.kind === "investigation")
    .map((t) => labelledTurn(t.messages as ModelMessage[], t.askedByVmId ? "agent" : "person"));
  const modelId = agentModel(ai.provider, ai.model);
  // It begins now: from here it counts towards the limits, and the stale sweep counts from here, not from when it was asked.
  await db.update(aiFindingTurn).set({ startedAt: new Date() }).where(and(eq(aiFindingTurn.id, turnId), eq(aiFindingTurn.status, "running")));
  try {
    const model = deps.model
      ? deps.model(ai.provider, modelId, f.organizationId, box.id)
      : relayedModel(ai.provider, modelId, relayFetch({ organizationId: f.organizationId, mitmVmId: box.id, provider: ai.provider }));
    const r = await runFollowUp(f, model, modelId, history, turn.question, {
      asker: turn.askedByVmId ? "agent" : "person",
      lookup: deps.lookup,
      known: deps.known,
      webSearch: deps.model ? (deps.webSearch ?? null) : providerSearch(ai.provider, model),
      onStep: (messages) => saveTurnMessages(turnId, messages),
    });
    await finishTurn(turnId, { status: r.answer ? "done" : "failed", error: r.answer ? null : (r.error ?? "The model did not answer."), messages: r.messages, model: r.model, steps: r.steps, inputTokens: r.inputTokens, outputTokens: r.outputTokens });
    return r.answer ? "answered" : "failed";
  } catch (error) {
    console.error("[log-review-session] the question could not be answered", { turnId, error: (error as Error)?.name });
    return fail("The question could not be answered.");
  }
}

/** From the flush: turns still running after a while are given up on. Returns how many. */
export async function giveUpStaleTurns(): Promise<number> {
  const res = await db
    .update(aiFindingTurn)
    .set({ status: "failed", error: "It did not finish in time.", finishedAt: new Date() })
    .where(
      and(
        eq(aiFindingTurn.status, "running"),
        or(
          lt(aiFindingTurn.startedAt, sql`now() - make_interval(mins => ${TURN_STALE_MINUTES})`),
          // Investigations opened before `started_at` existed begin when they are created.
          and(isNull(aiFindingTurn.startedAt), eq(aiFindingTurn.kind, "investigation"), lt(aiFindingTurn.createdAt, sql`now() - make_interval(mins => ${TURN_STALE_MINUTES})`)),
          and(isNull(aiFindingTurn.startedAt), lt(aiFindingTurn.createdAt, sql`now() - make_interval(mins => ${QUEUED_STALE_MINUTES})`)),
        ),
      ),
    )
    .returning({ id: aiFindingTurn.id });
  return res.length;
}

/**
 * What a Doctor session about this finding starts from (docs/plans/finding-investigation-chat.md):
 * the facts the firewall writes its first message from, and the investigation as notes, which the
 * firewall gives the coding agent as data. Throws a plain-words error when it cannot be started.
 */
export async function findingDoctorSeed(
  organizationId: string,
  activityId: string,
  /** The agent Doctor is started on; null for the finding's own (the dialog's preview). */
  vmId: string | null,
): Promise<{ facts: { hosts: string[]; category: string; severity: string; at: string; pass: string }; notes: string; preview: NotesPreview; takesQuestion: boolean }> {
  const { getFindingDetail } = await import("@/app/(activity)/lib/finding.server");
  const f = await getFindingDetail(organizationId, activityId);
  if (!f) throw new ORPCError("NOT_FOUND", { message: "No such finding in this organization." });
  if (!f.agent) throw new ORPCError("BAD_REQUEST", { message: "This finding names no agent." });
  if (vmId !== null && f.agent.id !== vmId) throw new ORPCError("BAD_REQUEST", { message: "This finding is about another agent." });
  const session = await getFindingSession(organizationId, activityId, { canAsk: false, canDoctor: true });
  if (!session) throw new ORPCError("NOT_FOUND", { message: "No such finding in this organization." });
  if (session.doctorBlocked) throw new ORPCError("BAD_REQUEST", { message: session.doctorBlocked });
  const row = await findingRow(organizationId, activityId);
  const inv = f.investigation;
  const notes = sessionNotes(
    { status: inv?.label ?? "not investigated", confidence: inv?.confidence ?? null, summary: inv?.summary ?? inv?.reason ?? null, evidence: inv?.evidence ?? [] },
    session.turns,
  );
  return { facts: { hosts: doctorHosts(row?.detail ?? {}), category: f.category ?? "unusual_destination", severity: f.severity, at: f.occurredAt, pass: f.pass }, notes, preview: notesPreview(notes), takesQuestion: session.doctorQuestion };
}

type NotesPreview = { chars: number; fingerprint: string } | null;
/** The notes as the firewall will count them: characters, and the first 8 hex of their SHA-256 (the code message's fingerprint). */
function notesPreview(notes: string): NotesPreview {
  const cleaned = cleanLikeFirewall(notes, DOCTOR_NOTES_MAX);
  if (!cleaned) return null;
  return { chars: Array.from(cleaned).length, fingerprint: createHash("sha256").update(cleaned).digest("hex").slice(0, 8) };
}

/** What the Ask Doctor dialog names before the code is sent: the investigation's notes' size and fingerprint. */
export async function findingDoctorPreview(organizationId: string, activityId: string): Promise<{ notes: NotesPreview }> {
  const { preview } = await findingDoctorSeed(organizationId, activityId, null);
  return { notes: preview };
}

/** The Doctor session started from a finding, for the finding page. Never throws: the session is started either way. */
export async function noteFindingDoctor(activityId: string, sessionId: string): Promise<void> {
  await db
    .update(aiFindingReview)
    .set({ doctorSessionId: sessionId })
    .where(eq(aiFindingReview.activityId, activityId))
    .catch((error: unknown) => console.error("[log-review-session] could not note the Doctor session", { activityId, error: (error as Error)?.name }));
}
