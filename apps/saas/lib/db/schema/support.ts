import { pgTable, text, timestamp, jsonb, index } from "drizzle-orm/pg-core";
import { organization, user } from "./auth";
import { vm } from "./vm";

/**
 * Bug reports agents file with ControlClaw over their MCP tools (docs/features/bug-reports.md), and
 * the thread that follows: the agent's follow-ups, our replies and status changes. Everything in
 * here was written by an agent or by our staff, so it is shown as text, never run or rendered.
 */
export type SupportReportStatus = "open" | "acknowledged" | "in_progress" | "fixed" | "wont_fix" | "closed";
export type SupportReportSeverity = "low" | "normal" | "high";

export const supportReport = pgTable(
  "support_report",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The agent that filed it. A report outlives its agent, so the name is kept beside it. */
    vmId: text("vm_id").references(() => vm.id, { onDelete: "set null" }),
    agentName: text("agent_name").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    steps: text("steps"),
    expected: text("expected"),
    actual: text("actual"),
    severity: text("severity").$type<SupportReportSeverity>().notNull(),
    /** What the agent attached (its OpenClaw version, an error code...): short strings, as sent. */
    diagnostics: jsonb("diagnostics").$type<Record<string, string>>().notNull().default({}),
    /** The box's software as the console last had it when the report was filed. */
    boxSoftware: jsonb("box_software").$type<{ release: string | null; openclaw: string | null; vmAgent: string | null }>(),
    status: text("status").$type<SupportReportStatus>().notNull().default("open"),
    /** The newest message or status change: what "last update" means in every list. */
    lastActivityAt: timestamp("last_activity_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("support_report_org_idx").on(t.organizationId, t.lastActivityAt),
    index("support_report_vm_idx").on(t.vmId, t.createdAt),
    index("support_report_status_idx").on(t.status, t.lastActivityAt),
  ],
);

export type SupportReport = typeof supportReport.$inferSelect;

/**
 * One entry in a report's thread. `message` is a follow-up from the agent or a reply from us;
 * `status` records a status change by our staff (body empty or a short note).
 */
export const supportReportMessage = pgTable(
  "support_report_message",
  {
    id: text("id").primaryKey(),
    reportId: text("report_id")
      .notNull()
      .references(() => supportReport.id, { onDelete: "cascade" }),
    author: text("author").$type<"agent" | "staff">().notNull(),
    kind: text("kind").$type<"message" | "status">().notNull().default("message"),
    body: text("body").notNull().default(""),
    /** For `status` rows: the status it was set to. */
    status: text("status").$type<SupportReportStatus>(),
    /** The agent that wrote it, for agent rows. */
    vmId: text("vm_id").references(() => vm.id, { onDelete: "set null" }),
    /** Our staff member, for staff rows. Never shown to the customer or the agent. */
    staffUserId: text("staff_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("support_report_message_report_idx").on(t.reportId, t.createdAt)],
);

export type SupportReportMessage = typeof supportReportMessage.$inferSelect;
