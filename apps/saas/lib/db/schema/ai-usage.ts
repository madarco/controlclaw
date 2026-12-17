import { pgTable, text, integer, bigint, doublePrecision, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { organization } from "./auth";

/**
 * AI usage (docs/features/ai-usage.md). Counts and costs only: never a prompt, a reply or a
 * session key.
 */

/** Who paid for the tokens: the plan's included tokens, a key of the organization's, a subscription. */
export type LlmUsageBilling = "included" | "key" | "subscription" | "other";

/**
 * Tokens per box, hour and model. An agent sends what OpenClaw recorded for its own model calls; a
 * firewall sends its own calls (the AI review, the content rules). A call is counted by the box that
 * made it, so the two never overlap. Each record carries the hour's total for its key, and the sink
 * replaces the row: a batch sent twice counts once. Kept 13 months.
 */
export const llmUsageHourly = pgTable(
  "llm_usage_hourly",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The box that made the calls. No FK: rows outlive a deleted box. */
    vmId: text("vm_id").notNull(),
    /** agent | firewall */
    source: text("source").notNull(),
    /** Start of the UTC hour. */
    hour: timestamp("hour").notNull(),
    /** OpenClaw's provider id (`controlclaw`, `openai`, ...), or the firewall's. */
    provider: text("provider").notNull(),
    /** OpenClaw's transport (`openai-codex-responses`, ...); "" when not known. */
    api: text("api").notNull().default(""),
    model: text("model").notNull(),
    /**
     * What the tokens were spent on. An agent: the kind of session (`chat`, `scheduled`, `email`,
     * `meeting`, `call`, `other`), never the session itself. A firewall: which check (`review`,
     * `log_review_agent` for an investigation's relayed calls, `messages`, `email`, `meetings`,
     * `apps`, `other`). "" from a box that does not say.
     */
    activity: text("activity").notNull().default(""),
    billing: text("billing").$type<LlmUsageBilling>().notNull(),
    /** The credential's provider at ingest (`openai_codex`, ...), null when none matched. */
    credentialProvider: text("credential_provider"),
    calls: integer("calls").notNull().default(0),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
    cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }).notNull().default(0),
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }).notNull().default(0),
    /** What OpenClaw priced the calls at, when it did. Shown nowhere yet; the page prices from the table. */
    reportedCostUsd: doublePrecision("reported_cost_usd"),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("llm_usage_hourly_key").on(t.organizationId, t.vmId, t.hour, t.provider, t.api, t.model, t.activity),
    index("llm_usage_hourly_org_hour_idx").on(t.organizationId, t.hour),
  ],
);

/**
 * The included tokens used this month, once an hour, from the 15-minute gateway read: what the
 * forecast reads. `usedUsd` is month to date (all keys of the month), `availableUsd` the plan plus
 * refill at that time. Kept 62 days.
 */
export const aiQuotaSample = pgTable(
  "ai_quota_sample",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    hour: timestamp("hour").notNull(),
    usedUsd: doublePrecision("used_usd").notNull(),
    availableUsd: doublePrecision("available_usd").notNull(),
  },
  (t) => [uniqueIndex("ai_quota_sample_org_hour").on(t.organizationId, t.hour)],
);

/**
 * An AI credit top-up bought in Stripe: dollars of usage at cost, added to the included tokens at
 * their rate. One row per Checkout session, which is what makes crediting idempotent.
 */
export const aiTopupPurchase = pgTable(
  "ai_topup_purchase",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    stripeSessionId: text("stripe_session_id").notNull().unique(),
    /** Dollars of usage bought (the Stripe quantity of the $1 price). */
    creditUsd: integer("credit_usd").notNull(),
    amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
    currency: text("currency").notNull().default("usd"),
    requestedByUserId: text("requested_by_user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("ai_topup_purchase_org_idx").on(t.organizationId, t.createdAt)],
);

/**
 * Tokens per run, when OpenClaw names the run a model call belongs to: the agent page's "most
 * expensive runs". The run's title comes from the activity log (`agent_activity`, an `agent_run`
 * row with the same run id), not from here. Replaced like `llm_usage_hourly`. Kept 35 days.
 */
export const llmRunUsage = pgTable(
  "llm_run_usage",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    vmId: text("vm_id").notNull(),
    runId: text("run_id").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    activity: text("activity").notNull().default(""),
    billing: text("billing").$type<LlmUsageBilling>().notNull(),
    credentialProvider: text("credential_provider"),
    /** The run's newest model call. */
    at: timestamp("at").notNull(),
    calls: integer("calls").notNull().default(0),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
    cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }).notNull().default(0),
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }).notNull().default(0),
  },
  (t) => [
    uniqueIndex("llm_run_usage_key").on(t.organizationId, t.vmId, t.runId, t.provider, t.model),
    index("llm_run_usage_org_vm_at_idx").on(t.organizationId, t.vmId, t.at),
  ],
);
