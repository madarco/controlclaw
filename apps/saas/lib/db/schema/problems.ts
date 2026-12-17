import { pgTable, text, timestamp, integer, boolean, jsonb, index, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { organization } from "./auth";
import { vm } from "./vm";

/**
 * What is wrong with an organization's agents right now, and what was (docs/features/problems.md,
 * docs/plans/problems.md). Filled by coded checks only: the activity ingest (model refusals), the
 * agent's minute sample (OpenClaw's state, channels, disk) and a sweep every five minutes over what
 * the console already stores. Metadata only: kinds, ids, counts and fixed reason codes.
 *
 * `watching` rows are a problem seen but not yet past its threshold; nobody sees them. A problem
 * that comes back after it resolved is a new row.
 */
export type ProblemState = "watching" | "open" | "resolved";
export type ProblemSeverity = "warn" | "err";

export const problem = pgTable(
  "problem",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The agent, or null for the firewall or the whole organization. */
    vmId: text("vm_id").references(() => vm.id, { onDelete: "cascade" }),
    /** One of `PROBLEM_KINDS` (app/(problems)/lib/problem-rules.ts). */
    kind: text("kind").notNull(),
    /** What it is about: a provider host, a connection or credential id, a server name. "" for none. */
    target: text("target").notNull().default(""),
    /** `<vmId or ->:<kind>:<target>`: one live row per key. */
    key: text("key").notNull(),
    severity: text("severity").$type<ProblemSeverity>().notNull(),
    state: text("state").$type<ProblemState>().notNull(),
    /** A fixed code (`auth`, `credit`, `logged_out`...), never text from a box. */
    reason: text("reason"),
    /** Failures in the current window (`window_start` on), for the kinds counted from traffic. */
    count: integer("count").notNull().default(0),
    windowStart: timestamp("window_start"),
    firstSeenAt: timestamp("first_seen_at").notNull(),
    lastSeenAt: timestamp("last_seen_at").notNull(),
    openedAt: timestamp("opened_at"),
    resolvedAt: timestamp("resolved_at"),
    /** Labels for the line (a provider's or a server's name), set by the check. Never box text. */
    detail: jsonb("detail").$type<Record<string, string | number | null>>().notNull().default({}),
    /** When the daily email last listed it, and at which severity, for "new or worse". */
    emailedAt: timestamp("emailed_at"),
    emailedSeverity: text("emailed_severity").$type<ProblemSeverity>(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("problem_org_key_live").on(t.organizationId, t.key).where(sql`${t.state} <> 'resolved'`),
    index("problem_org_state_idx").on(t.organizationId, t.state),
    index("problem_resolved_at_idx").on(t.resolvedAt),
  ],
);

export type Problem = typeof problem.$inferSelect;

/**
 * The daily problems email: on unless an owner or admin turned it off, and when it last went out.
 * No row means on and never sent.
 */
export const orgProblemSettings = pgTable("org_problem_settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  emails: boolean("emails").notNull().default(true),
  lastEmailAt: timestamp("last_email_at"),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});
