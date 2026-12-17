import { z } from "zod";

export const verdictFilterSchema = z.enum(["all", "allow", "ask", "block"]);
export type VerdictFilter = z.infer<typeof verdictFilterSchema>;

/**
 * Which log the page reads. `decisions` is the `event` table (console actions, permission
 * decisions); the others are `agent_activity`: `network` (one row per outbound request through
 * the org proxy), `tools` (one row per tool call OpenClaw made), `runs` (one row per agent run),
 * `findings` (what the firewall's AI review flagged), `connectors` (one row per app action an
 * agent ran through the firewall's connector runtime), `mcp` (one row per console tool called over
 * MCP, by a person's client or by an agent).
 */
export const sourceFilterSchema = z.enum(["decisions", "network", "tools", "runs", "findings", "connectors", "brain", "mcp"]);
export type SourceFilter = z.infer<typeof sourceFilterSchema>;


/** `agent_activity.source` values behind each non-decision view. */
export const SOURCE_TO_ACTIVITY_SOURCES: Record<Exclude<SourceFilter, "decisions">, string[]> = {
  // `webhook` is here because an inbound delivery is network traffic through the firewall, and
  // the whole promise of docs/plans/webhooks.md §6 is that every delivery, and every refusal, is
  // on this page. Without it the rows land in `agent_activity` and no view ever reads them.
  //
  // `disk_open` is here for the same reason, and it is load-bearing rather than tidy: a box opening
  // another box's encrypted disk is a request arriving over the org's private network and being
  // allowed or refused, and `docs/security-design.md` treats "the customer sees it happen" as the
  // thing that makes the clone case an acceptable residual. A row nothing reads would make that
  // sentence false. See docs/plans/disk-encryption.md §8.1.
  //
  // `content_rule`: a content rule that stopped, held or recorded a message is a decision of the
  // firewall about traffic too (docs/features/content-rules.md). Metadata only.
  //
  // `email_held`: incoming mail the email rules held back, reason only (docs/features/email-rules.md).
  network: ["egress", "webhook", "disk_open", "content_rule", "email_held"],
  tools: ["tool_action"],
  runs: ["agent_run"],
  findings: ["ai_review"],
  connectors: ["connector_run"],
  // The organization's brain: each agent's call to it, its nightly run, and what people did on its
  // own pages (edited, imported, exported).
  brain: ["brain_call", "brain_cycle", "brain_page"],
  // Tools called on the console through MCP, by a person's client or by an agent.
  mcp: ["mcp_call"],
};

export const listActivityInputSchema = z.object({
  source: sourceFilterSchema.optional().default("decisions"),
  verdict: verdictFilterSchema.optional().default("all"),
  q: z.string().trim().max(200).optional().default(""),
  /**
   * Network: show routine traffic too (model calls and channel polling let through by the rules
   * ControlClaw adds for providers and channels, with the organization's own key). Hidden when left
   * out, unless `q` is given; still counted on the Overview and per rule. Routine rows are kept
   * ROUTINE_ACTIVITY_RETENTION_DAYS (3), so this only finds the last 3 days of them.
   */
  routine: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).optional().default(25),
  offset: z.number().int().min(0).optional().default(0),
});
export type ListActivityInput = z.infer<typeof listActivityInputSchema>;

/**
 * What the badge on a row says. `block` is a refusal: the firewall or a rule said no, or a person
 * denied a request. `error` is something of ours that did not work — a change that did not apply, a
 * box that did not answer, a tool call that failed — shown as "failed" so it does not read as the
 * firewall blocking anything. Filters and counts only know the first three; `error` rows are in "All".
 */
export type Verdict = "allow" | "ask" | "block" | "error" | null;

export type ActivityRow = {
  id: string;
  createdAt: string;
  verdict: Verdict;
  source: string;
  message: string;
  /** Hover text for a row whose message is shortened or can be cut off: the full sentence. */
  title?: string;
  agent: string | null;
  type: string;
  /** Network rows only: upstream HTTP status (null when the request was blocked or failed). */
  statusCode?: number | null;
  /** Network rows only: the egress rule that decided the request, if any. */
  rule?: string | null;
  /** Tool and run rows: OpenClaw's status word (`started`, `succeeded`, `failed`, ...). */
  status?: string | null;
  /** Finding rows: the agent and the review run on the firewall, for "See the review". */
  review?: { vmId: string; runId: string };
  /**
   * Finding rows that name one host: what False alarm saves, and `markedId` once it is saved
   * (docs/features/ai-firewall-review.md#false-alarms).
   */
  falseAlarm?: { host: string; category: string; vmId: string | null; markedId: string | null };
  /** A page of the console that shows what this row is about (a batch of agents, a finding). */
  link?: { href: string; label: string };
  /**
   * Finding rows: what the investigation made of it (docs/plans/ai-log-review-agent.md). `tone`
   * picks the badge's colour: `bad` confirmed, `ok` dismissed, `muted` anything else.
   */
  check?: { status: string; label: string; tone: "bad" | "ok" | "muted" };
  /**
   * Finding rows: the later findings of the same agent on the same hosts with the same kind of
   * problem, within a day, that are shown as this count instead of rows of their own.
   */
  repeats?: { count: number; lastAt: string };
  /** App rows: the app, for its logo tile. */
  app?: { name: string; home: string | null };
};

export type ActivityCounts = {
  all: number;
  allow: number;
  ask: number;
  block: number;
};

export type ListActivityOutput = {
  rows: ActivityRow[];
  counts: ActivityCounts;
  total: number;
  /** Network: routine requests left out of the rows and the counts (0 when shown). */
  routine?: number;
};

export const VERDICT_TO_EVENT_TYPE: Record<
  Exclude<VerdictFilter, "all">,
  "permission.approved" | "permission.created" | "permission.denied"
> = {
  allow: "permission.approved",
  ask: "permission.created",
  block: "permission.denied",
};

/** Network rows: `agent_activity.status` per verdict filter. */
export const VERDICT_TO_ACTIVITY_STATUS: Record<Exclude<VerdictFilter, "all">, "allowed" | "asked" | "blocked"> = {
  allow: "allowed",
  ask: "asked",
  block: "blocked",
};

/**
 * Tool and run rows reuse the three verdict slots: green for finished well, amber for still
 * running, red for anything that did not finish well. The filter pills are relabelled per view.
 */
export const VERDICT_TO_AUDIT_STATUSES: Record<Exclude<VerdictFilter, "all">, string[]> = {
  allow: ["succeeded"],
  ask: ["started", "asked"],
  block: ["failed", "timed_out", "cancelled", "blocked"],
};

export const AUDIT_STATUS_TO_VERDICT: Record<string, Exclude<VerdictFilter, "all">> = {
  succeeded: "allow",
  started: "ask",
  asked: "ask",
  failed: "block",
  timed_out: "block",
  cancelled: "block",
  blocked: "block",
};

/** AI review findings reuse the three slots for their severity: low, medium, high. */
export const VERDICT_TO_FINDING_SEVERITY: Record<Exclude<VerdictFilter, "all">, "low" | "medium" | "high"> = {
  allow: "low",
  ask: "medium",
  block: "high",
};

export const FINDING_SEVERITY_TO_VERDICT: Record<string, Exclude<VerdictFilter, "all">> = {
  low: "allow",
  medium: "ask",
  high: "block",
};

/**
 * The badge for a tool, run or app-call status. A call that failed or timed out is an `error`, not
 * a `block`: nothing refused it. `blocked` (a rule stopped it) stays a block, and the filter pills
 * still group them all under "Failed" through `AUDIT_STATUS_TO_VERDICT`.
 */
export function auditVerdict(status: string): Verdict {
  if (status === "failed" || status === "timed_out") return "error";
  return AUDIT_STATUS_TO_VERDICT[status] ?? null;
}

/** OpenClaw's status words as shown in the console. */
export const AUDIT_STATUS_LABEL: Record<string, string> = {
  started: "running",
  succeeded: "succeeded",
  failed: "failed",
  timed_out: "timed out",
  cancelled: "cancelled",
  blocked: "blocked",
  asked: "waiting for a person",
};

/** Filter pill labels per view. */
export const VERDICT_LABELS: Record<SourceFilter, Record<VerdictFilter, string>> = {
  decisions: { all: "All", allow: "Allowed", ask: "Asked", block: "Blocked" },
  network: { all: "All", allow: "Allowed", ask: "Asked", block: "Blocked" },
  tools: { all: "All", allow: "Succeeded", ask: "Running", block: "Failed" },
  runs: { all: "All", allow: "Succeeded", ask: "Running", block: "Failed" },
  findings: { all: "All", allow: "Low", ask: "Medium", block: "High" },
  connectors: { all: "All", allow: "Succeeded", ask: "Asked", block: "Failed or blocked" },
  brain: { all: "All", allow: "Succeeded", ask: "Running", block: "Failed" },
  mcp: { all: "All", allow: "Succeeded", ask: "Running", block: "Failed or refused" },
};
