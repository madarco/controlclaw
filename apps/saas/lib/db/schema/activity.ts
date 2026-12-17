import { sql } from "drizzle-orm";
import { pgTable, text, timestamp, jsonb, index, uniqueIndex, integer, bigint } from "drizzle-orm/pg-core";
import { organization } from "./auth";

/**
 * High-volume, metadata-only record of what an agent did: one row per outbound request seen by
 * the org proxy (`source = "egress"`), later one per tool call / run shipped from the box.
 * Kept apart from `event` (the decision and lifecycle log) so the Activity page and the Overview
 * feed stay fast, and pruned by the daily retention job (ACTIVITY_RETENTION_DAYS).
 *
 * Never holds request bodies, header values, query strings, tool arguments or chat text.
 */
export const agentActivity = pgTable(
  "agent_activity",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The OpenClaw box the record belongs to. No FK: rows outlive a deleted box. */
    vmId: text("vm_id"),
    /** egress | tool_action | agent_run | message */
    source: text("source").notNull(),
    /** allowed | blocked | asked (egress); started | succeeded | failed | ... (phase 3) */
    status: text("status").notNull(),
    /** When it happened on the box, not when it was inserted. */
    occurredAt: timestamp("occurred_at").notNull(),
    /**
     * When a run or tool call started (`agent_run`, `tool_action`): the earliest record seen for the
     * key. The upsert moves `occurred_at` to the finished event and never moves this one later, so
     * the Home tab's timeline has both ends. Null on other sources and on rows from before it
     * existed; readers fall back to `occurred_at`.
     */
    startedAt: timestamp("started_at"),
    /** One line, e.g. `GET api.github.com/repos/x`. */
    summary: text("summary").notNull(),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
    /** `egress:<flow_id>`; makes the box's at-least-once upload idempotent. */
    dedupeKey: text("dedupe_key").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("agent_activity_org_occurred_idx").on(t.organizationId, t.occurredAt),
    index("agent_activity_org_source_occurred_idx").on(t.organizationId, t.source, t.occurredAt),
    // One agent's day (the Home tab's cards) without scanning the organization's.
    index("agent_activity_org_vm_occurred_idx").on(t.organizationId, t.vmId, t.occurredAt),
    // One agent's newest row of one kind (the Agents list's last action, once a minute per tab):
    // without the source, a walk past a week of egress rows to find a tool call.
    index("agent_activity_org_vm_source_occurred_idx").on(t.organizationId, t.vmId, t.source, t.occurredAt),
    // Routine network rows only, for their 3-day prune (retention.server.ts). Without it each batch
    // of that prune reads the whole table to find one day of them.
    index("agent_activity_routine_occurred_idx")
      .on(t.occurredAt)
      .where(sql`source = 'egress' and detail ? 'routine'`),
    uniqueIndex("agent_activity_org_dedupe_key").on(t.organizationId, t.dedupeKey),
  ],
);

export type AgentActivity = typeof agentActivity.$inferSelect;

/**
 * Egress requests per agent, hour and status (docs/plans/firewall-overview-charts.md). Filled at
 * ingest for the rows really inserted, so a batch the box sends twice counts once. Raw rows are
 * kept 30 days, routine ones 3; this is kept 13 months, and serves the Firewall Overview's 7-day
 * chart and the month's count without scanning raw rows.
 *
 * `vm_id` is the agent, or "" for traffic not tied to one (the firewall's own updates): an empty
 * string rather than null so the unique index treats those rows as one group.
 */
export const egressHourly = pgTable(
  "egress_hourly",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    vmId: text("vm_id").notNull().default(""),
    /** Start of the UTC hour. */
    hour: timestamp("hour").notNull(),
    /** allowed | blocked | asked */
    status: text("status").notNull(),
    count: integer("count").notNull().default(0),
    /** Sum and count of `durationMs` over allowed, non-tunnel requests of 25 s or less. */
    durationMsSum: bigint("duration_ms_sum", { mode: "number" }).notNull().default(0),
    durationN: integer("duration_n").notNull().default(0),
  },
  (t) => [
    uniqueIndex("egress_hourly_org_vm_hour_status").on(t.organizationId, t.vmId, t.hour, t.status),
    index("egress_hourly_org_hour_idx").on(t.organizationId, t.hour),
  ],
);

/**
 * Matches per Security rule, agent, hour and outcome (docs/plans/rule-metrics.md): what the
 * Firewall page's Most used rules and Security rules section and the counts on Security rules read. Filled at ingest
 * for the rows really inserted (Messages, Email, Websites, Integrations) and when a permission
 * request is created (Auto approve), so a batch the firewall sends twice counts once. Kept 13
 * months, like `egress_hourly`.
 *
 * `rule_key` is the rule's id; `default` when no rule matched ("Every other site"); `in` / `out` for
 * Email, which counts only what "Everyone else" did; `name:<name>` for an Integrations record from a
 * firewall too old to send the id. `name` is the last name a record carried, for rules whose names
 * live on the firewall.
 */
export const ruleHourly = pgTable(
  "rule_hourly",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The agent, or "" for none (as in `egress_hourly`). */
    vmId: text("vm_id").notNull().default(""),
    /** Start of the UTC hour. */
    hour: timestamp("hour").notNull(),
    /** messages | email | websites | apps | auto: the tabs of Security rules. */
    ruleType: text("rule_type").notNull(),
    ruleKey: text("rule_key").notNull(),
    /** allowed | asked | held | blocked | recorded */
    outcome: text("outcome").notNull(),
    count: integer("count").notNull().default(0),
    /** The newest match counted in the hour. */
    lastAt: timestamp("last_at").notNull(),
    name: text("name"),
  },
  (t) => [
    uniqueIndex("rule_hourly_org_vm_hour_rule_outcome").on(t.organizationId, t.vmId, t.hour, t.ruleType, t.ruleKey, t.outcome),
    index("rule_hourly_org_hour_idx").on(t.organizationId, t.hour),
  ],
);
