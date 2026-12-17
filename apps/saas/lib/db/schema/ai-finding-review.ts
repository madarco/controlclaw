import { boolean, index, integer, jsonb, pgTable, real, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { organization, user } from "./auth";
import { agentActivity } from "./activity";

/**
 * What the console added to one AI Log Review finding (docs/plans/ai-log-review-agent.md): the
 * host lookups done for every finding, and the investigation of a medium or high one. One row per
 * `ai_review` row in `agent_activity`, removed with it, so it is kept as long as Findings are.
 */
export const aiFindingReview = pgTable(
  "ai_finding_review",
  {
    activityId: text("activity_id")
      .primaryKey()
      .references(() => agentActivity.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    vmId: text("vm_id"),
    /**
     * pending | running | confirmed | dismissed | uncertain (it leaned towards a false alarm but was
     * not sure, so it is kept like a confirmed one) | not_investigated | failed
     */
    status: text("status").notNull(),
    /** Why it was not investigated, or why the investigation failed. Plain words, shown as is. */
    reason: text("reason"),
    /** The investigation's confidence in its verdict, 0 to 1. */
    confidence: real("confidence"),
    /** The investigation's summary, at most 600 characters. Written from traffic: never emailed. */
    summary: text("summary"),
    /** `[{kind, text}]`, at most 8, each cut to 300 characters. */
    evidence: jsonb("evidence").$type<Array<{ kind: string; text: string }>>(),
    /**
     * `hosts` (with `at`): per host, reverse DNS, addresses, RDAP owner and network, ASN, the port's
     * service. Two markers sit beside them: `startedAt`, written when the Inngest job starts, and
     * `resentAt`, written when the flush sent the job once more (`resendStuckInvestigations`). Null
     * means the job never started and was never sent again.
     */
    enrichment: jsonb("enrichment").$type<Record<string, unknown>>(),
    /**
     * A dismissed high finding with a hard sign (a refused or failed request, a tripwire, a raw IP)
     * is still emailed: the agent's verdict alone does not keep it from a person.
     */
    emailAnyway: boolean("email_anyway").notNull().default(false),
    model: text("model"),
    steps: integer("steps"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    /**
     * When the finding may go into an email: at once when it is not investigated, when the
     * investigation ends, or by the flush when it is still pending after a while. Set to the
     * database's `now()`, which the email's window is compared against.
     */
    readyAt: timestamp("ready_at"),
    /**
     * A repeat that took another finding's verdict: that finding, whose session is the one to read.
     * Null when the other finding is gone.
     */
    reusedFrom: text("reused_from").references(() => agentActivity.id, { onDelete: "set null" }),
    /**
     * A repeat: the first finding of this agent on the same hosts with the same kind of problem in
     * the 24 hours before (`REPEAT_HOURS`). A repeat is not emailed unless its verdict is confirmed,
     * and the Findings list shows it as a count on that first finding. Null when it is not one, or
     * when the first one is gone.
     */
    repeatOf: text("repeat_of").references(() => agentActivity.id, { onDelete: "set null" }),
    /** The Doctor session last started from this finding (`ai_finding_doctor`), for the finding page. */
    doctorSessionId: text("doctor_session_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    finishedAt: timestamp("finished_at"),
  },
  (t) => [
    index("ai_finding_review_org_ready_idx").on(t.organizationId, t.readyAt),
    index("ai_finding_review_status_idx").on(t.status, t.createdAt),
    // For the foreign key: deleting an activity row looks up the reviews that reused it.
    index("ai_finding_review_reused_from_idx").on(t.reusedFrom),
    // The Findings list's count of repeats, and the foreign key.
    index("ai_finding_review_repeat_of_idx").on(t.repeatOf),
  ],
);

export type AiFindingReview = typeof aiFindingReview.$inferSelect;

/**
 * The investigation's session (docs/plans/finding-investigation-chat.md): turn 0 is the
 * investigation, each later turn a follow-up question (a person's, or the agent's that a person
 * approved) and the answer. `messages` are the
 * AI SDK's model messages of that turn (the question or the finding, the model's text, each tool call
 * and its result, the provider's web searches), cut to size, so the next turn continues from them.
 * Deleted with the finding.
 */
export const aiFindingTurn = pgTable(
  "ai_finding_turn",
  {
    id: text("id").primaryKey(),
    activityId: text("activity_id")
      .notNull()
      .references(() => agentActivity.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    /** `investigation` (turn 0) or `question`. */
    kind: text("kind").$type<"investigation" | "question">().notNull(),
    /** The question; null for the investigation. */
    question: text("question"),
    /** The person who asked, or who approved the agent's question. */
    askedBy: text("asked_by").references(() => user.id, { onDelete: "set null" }),
    /** Set when the finding's agent wrote the question (`request_ai_finding_ask`): its words, not a person's. */
    askedByVmId: text("asked_by_vm_id"),
    /** running | done | failed */
    status: text("status").$type<"running" | "done" | "failed">().notNull(),
    /** Why it failed, in plain words. */
    error: text("error"),
    messages: jsonb("messages").$type<unknown[]>().notNull().default([]),
    model: text("model"),
    steps: integer("steps"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    /** When the work began: a question can wait in the queue first. */
    startedAt: timestamp("started_at"),
    finishedAt: timestamp("finished_at"),
  },
  (t) => [uniqueIndex("ai_finding_turn_seq").on(t.activityId, t.seq), index("ai_finding_turn_org_created_idx").on(t.organizationId, t.createdAt)],
);

export type AiFindingTurn = typeof aiFindingTurn.$inferSelect;

/**
 * Answers from public lookups (DNS, RDAP, ASN), shared by every organization: they name hosts and
 * networks, never anything about an organization. Dropped after `expires_at` by the daily prune.
 */
export const netLookupCache = pgTable(
  "net_lookup_cache",
  {
    /** `rdap:ip:1.2.3.4`, `ptr:1.2.3.4`, `asn:24940`, … */
    key: text("key").primaryKey(),
    value: jsonb("value").$type<Record<string, unknown>>().notNull(),
    expiresAt: timestamp("expires_at").notNull(),
  },
  (t) => [index("net_lookup_cache_expires_idx").on(t.expiresAt)],
);
