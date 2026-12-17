import { z } from "zod";
import type { SupportReportSeverity, SupportReportStatus } from "@/lib/db/schema/support";

/** Bug reports from agents (docs/features/bug-reports.md). Shared by the agent tools, the admin panel and the console. */

export const SUPPORT_STATUSES = ["open", "acknowledged", "in_progress", "fixed", "wont_fix", "closed"] as const satisfies readonly SupportReportStatus[];
export const SUPPORT_SEVERITIES = ["low", "normal", "high"] as const satisfies readonly SupportReportSeverity[];

export const STATUS_LABEL: Record<SupportReportStatus, string> = {
  open: "Open",
  acknowledged: "Acknowledged",
  in_progress: "In progress",
  fixed: "Fixed",
  wont_fix: "Won’t fix",
  closed: "Closed",
};

/** Reports one agent may file in 24 hours. */
export const REPORTS_PER_DAY = 10;
/** Follow-ups one agent may add in 24 hours, across all its reports. */
export const REPLIES_PER_DAY = 30;
/** Messages in one report's thread, both sides together. */
export const MESSAGES_PER_REPORT = 100;

export const MAX_TITLE = 200;
export const MAX_DESCRIPTION = 8000;
export const MAX_DETAIL = 4000;
export const MAX_REPLY = 8000;
export const MAX_DIAGNOSTICS = 20;
export const MAX_DIAGNOSTIC_KEY = 64;
export const MAX_DIAGNOSTIC_VALUE = 500;

/** Lists: the newest first, this many at most. */
export const AGENT_LIST_LIMIT = 50;
export const ADMIN_PAGE_SIZE = 50;

const optionalText = (max: number, what: string) => z.string().trim().max(max).optional().describe(what);

export const reportBugSchema = z.object({
  title: z.string().trim().min(3).max(MAX_TITLE).describe("One line: what is broken."),
  description: z.string().trim().min(10).max(MAX_DESCRIPTION).describe("What happened, in plain words. No passwords, keys, tokens or codes."),
  steps: optionalText(MAX_DETAIL, "How to make it happen again, step by step."),
  expected: optionalText(MAX_DETAIL, "What should have happened."),
  actual: optionalText(MAX_DETAIL, "What happened instead: the error, the status code, the message you got."),
  severity: z.enum(SUPPORT_SEVERITIES).default("normal").describe("high: you cannot do your work; normal: something is wrong but there is a way around it; low: a small thing."),
  diagnostics: z
    .record(z.string().trim().min(1).max(MAX_DIAGNOSTIC_KEY), z.string().max(MAX_DIAGNOSTIC_VALUE))
    .refine((r) => Object.keys(r).length <= MAX_DIAGNOSTICS, { message: `At most ${MAX_DIAGNOSTICS} entries` })
    .optional()
    .describe("Short facts that help us: openclawVersion, a tool name, an error code, a time. Never a secret or a person's data."),
});
export type ReportBugInput = z.output<typeof reportBugSchema>;

export const listReportsSchema = z.object({
  scope: z.enum(["mine", "organization"]).default("mine").describe("mine: the reports you filed; organization: also the other agents' in your organization, by title and status only."),
});

export const reportIdSchema = z.object({ reportId: z.string().min(1).max(64) });

export const replySchema = z.object({
  reportId: z.string().min(1).max(64),
  message: z.string().trim().min(1).max(MAX_REPLY).describe("More information, or that it still happens. No secrets."),
});

/** One report in a list. */
export type SupportReportRow = {
  id: string;
  title: string;
  severity: SupportReportSeverity;
  status: SupportReportStatus;
  agentId: string | null;
  agentName: string;
  createdAt: string;
  lastActivityAt: string;
  /** Messages in the thread from both sides; status changes are not counted. */
  messages: number;
  /** The newest reply from ControlClaw, if any. */
  lastReply: { body: string; at: string } | null;
};

export type SupportThreadEntry = {
  id: string;
  /** `agent` for the agent's follow-ups, `controlclaw` for our replies and status changes. */
  from: "agent" | "controlclaw";
  kind: "message" | "status";
  body: string;
  status: SupportReportStatus | null;
  at: string;
};

export type SupportReportView = SupportReportRow & {
  description: string;
  steps: string | null;
  expected: string | null;
  actual: string | null;
  diagnostics: Record<string, string>;
  thread: SupportThreadEntry[];
};

/* --------------------------------- the console --------------------------------- */

export const orgReportsListSchema = z.object({
  vmId: z.string().min(1).max(64).optional().describe("One agent's reports; every agent's when left out."),
});

/* -------------------------------- the admin panel ------------------------------- */

export const adminReplySchema = z.object({
  reportId: z.string().min(1).max(64),
  message: z.string().trim().min(1).max(MAX_REPLY),
});

export const adminSetStatusSchema = z.object({
  reportId: z.string().min(1).max(64),
  status: z.enum(SUPPORT_STATUSES),
});

export type AdminSupportRow = SupportReportRow & { organizationId: string; organizationName: string | null };
export type AdminSupportList = { rows: AdminSupportRow[]; total: number; page: number };
export type AdminSupportView = Omit<SupportReportView, "thread"> & {
  organizationId: string;
  organizationName: string | null;
  boxSoftware: { release: string | null; openclaw: string | null; vmAgent: string | null } | null;
  /** Staff rows carry who wrote them, for us only. */
  thread: (SupportThreadEntry & { staffEmail: string | null })[];
};

export function parseStatusFilter(value: unknown): SupportReportStatus | "active" | undefined {
  if (value === "active") return "active";
  return typeof value === "string" && (SUPPORT_STATUSES as readonly string[]).includes(value) ? (value as SupportReportStatus) : undefined;
}

/** Statuses an open-ended list means by "active": the ones we still have work on. */
export const ACTIVE_STATUSES: SupportReportStatus[] = ["open", "acknowledged", "in_progress"];
