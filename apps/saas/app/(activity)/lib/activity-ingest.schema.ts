import { sanitizePhoneActivity } from "@/lib/firewall/phone-activity";
import { sanitizeAgentMailActivity } from "@/lib/firewall/agentmail-activity";
import { z } from "zod";
import { AI_CATEGORIES } from "@controlclaw/console-ui/lib/egress-ai-schema";

/**
 * What a box may ship to `POST /api/vm-agent/activity`.
 *
 * - `egress` (no `source` field, or `source: "egress"`): the org proxy (mitm box), one record
 *   per outbound request, straight from its traffic log (cc-proxy, `rust/bins/cc-proxy/src/log/record.rs`).
 * - `ai_review`: the org proxy's AI review (`rust/bins/mitm-agent/src/channels/ai/review.rs`), one record
 *   per finding from the after-the-fact review or the periodic scan.
 * - `connector_run`: the org proxy's OpenConnector runtime
 *   (`rust/bins/mitm-agent/src/integrations/connectors/runs.rs`), one record per app action an agent ran through
 *   it. A connector call leaves from the firewall, so it produces no egress row of the agent's
 *   own; this is the only place it appears, and the runtime token it was made with is what ties
 *   it to an agent.
 * - `tool_action` / `agent_run`: an OpenClaw box, one record per OpenClaw audit ledger event
 *   (`rust/bins/vm-agent/src/platform/audit.rs`). Started and finished events of the same tool call or run
 *   share a dedupe key, so the finished one updates the row the started one created.
 *
 * Field caps and `.strip()` keep a hostile box from stuffing the table; the unique dedupe key
 * keeps at-least-once upload idempotent.
 */

export { AI_CATEGORIES, AI_CATEGORY_LABEL, type AiCategory } from "@controlclaw/console-ui/lib/egress-ai-schema";
/**
 * The `rule` on an egress record the proxy allowed because the agent was running a confirmed update
 * (`UPDATE_RULE` in rust/bins/cc-proxy/src/http/policy.rs; apps/saas/docs/features/agent-updates.md).
 */
export const UPDATE_TRAFFIC_RULE = "agent_update";

/**
 * A free-text field the box fills from data we do not control (a rule's match domain, an upstream
 * error, a placeholder shaped like the real credential). Over `max` it is cut, not refused: one
 * long label must not cost a record, let alone the batch it came in. `inputMax` still refuses
 * something no firewall writes.
 */
function clipped(max: number, inputMax = 8192) {
  return z
    .string()
    .max(inputMax)
    .transform((v) => (v.length > max ? `${v.slice(0, max - 1)}…` : v));
}

export const EGRESS_EFFECTS = ["allow", "block", "require_permission", "tunnel", "drop", "residential"] as const;
export type EgressEffect = (typeof EGRESS_EFFECTS)[number];

export const egressRecordSchema = z
  .object({
    source: z.literal("egress").optional(),
    flow_id: z.string().min(1).max(64),
    ts: z.number().finite(),
    vm_id: z.string().max(64).nullish(),
    host: z.string().max(253).default(""),
    method: clipped(16).nullish(),
    // Google can send long asset paths. Omit that optional metadata instead of
    // rejecting every record in the batch, including adjacent voice activity.
    path: z.string().max(2048).nullish().catch(null),
    port: z.number().int().nullish(),
    effect: z.enum(EGRESS_EFFECTS),
    rule: clipped(200).nullish(),
    /** The Websites rule that decided, by id (docs/plans/rule-metrics.md). Absent on older firewalls and when no rule did. */
    rule_id: z.string().max(64).nullish().catch(null),
    /**
     * The provider or channel whose rule ControlClaw added let this through (`managed-egress.ts`),
     * copied by the proxy from the rule. With the organization's own key swapped in it is routine
     * traffic, out of Activity by default (`ROUTINE` in activity.rpc.ts).
     */
    managed: z.string().regex(/^[a-z0-9_]{1,64}$/).nullish().catch(null),
    /** On a firewall gate's record since T-222: `bytes_out` is what the agent sent (the gates wrote it the other way round before). */
    sizes: z.literal("out_is_sent").nullish().catch(null),
    /** `sent`: an email send the email rules let through. */
    email: z.literal("sent").nullish().catch(null),
    /** Why the email rules refused a send (`not_allowed`, `hourly_limit`, …): a fixed word, never an address. */
    email_reason: z.string().regex(/^[a-z_]{1,64}$/).nullish().catch(null),
    permission_id: z.string().max(128).nullish(),
    status: z.number().int().nullish(),
    duration_ms: z.number().int().nullish(),
    bytes_in: z.number().int().nullish(),
    bytes_out: z.number().int().nullish(),
    /**
     * What the proxy swapped in: placeholders, and custom secrets by name. A placeholder is shaped
     * like the credential it stands for, so a ChatGPT sign-in's is a ~150-character JWT and an
     * Anthropic setup token's is over 80. Those are cut to 64 and the list to 20; only a list that
     * is not a list of strings is dropped, and then only the list.
     */
    swapped: z
      .array(clipped(64))
      .max(200)
      .transform((v) => v.slice(0, 20))
      .nullish()
      .catch(null),
    /**
     * The website login this record is about (docs/plans/website-credentials.md): its name, never
     * its password or placeholder. On a sign-in the proxy put the password into, on a placeholder
     * the tripwire stopped, and on the firewall's own records of a login being added, used or removed.
     */
    login: z.string().max(64).nullish().catch(null),
    /**
     * On a stand-in the tripwire stopped on the login's OWN site (docs/plans/login-swap-scope.md):
     * `page`, not one of its sign-in addresses; `pending`, an address read off the sign-in page that
     * the owner has not allowed yet; `no_page`, the login has no sign-in page; `place`, not in the
     * body of a form; `http`, not https; `basic`, an HTTP Basic header on a login not saved as one;
     * `header`, a login saved as HTTP Basic, anywhere but that header; `body`, not the whole value
     * of one form field; `field`, not the sign-in form's password field; `expired`, an allowed
     * address that left the sign-in page 30 days ago; `error`, the firewall could not check the
     * request and refused it; `method`, the request asked to be run as another verb. Absent when it was sent to another site.
     */
    login_why: z.enum(["page", "pending", "expired", "no_page", "place", "body", "field", "http", "basic", "header", "error", "method"]).nullish().catch(null),
    /** Set on a flow that left through the org's residential exit rather than the firewall. */
    exit: z.literal("residential").nullish().catch(null),
    /**
     * Which country that flow was asked to come out in, when a rule or the org chose one. Held to
     * the same shape as every other layer (`normalizeCountry`, `countryFromUsername`): anything
     * else is dropped rather than rendered, so the console cannot end up saying "d (d)".
     */
    exit_country: z.string().regex(/^[A-Za-z]{2}$/).transform((v) => v.toUpperCase()).nullish().catch(null),
    /**
     * How the AI Gateway refused an included-tokens call (docs/features/included-ai-tokens.md).
     * `used_up` is this organisation's own monthly allowance; `no_credit` is ControlClaw's gateway
     * account with nothing left, which pauses the included tokens for everyone; `ok` is a call
     * that went through, which the firewall reads to know the outage is over and which is NOT
     * kept on the row (every successful call would carry it, for nothing the console shows).
     */
    included: z.enum(["used_up", "no_credit", "ok"]).nullish().catch(null),
    /**
     * Why a model provider refused a call on the agent's own key: `auth`, `credit` or `rate_limit`
     * (the proxy's `classify_model_error`). The problems list counts it (docs/features/problems.md).
     */
    model_error: z.enum(["auth", "credit", "rate_limit"]).nullish().catch(null),
    error: clipped(200).nullish(),
    /** Inline AI review's say on this request, when its rule asked (ai-firewall-review.md). */
    ai: z
      .object({
        verdict: z.enum(["allow", "ask", "block"]),
        category: z.enum(AI_CATEGORIES).nullish().catch(null),
        cached: z.boolean().optional(),
        /** Set when the AI approved an Ask on a person's behalf, under the rule's policy. */
        by: z.literal("ai").optional().catch(undefined),
      })
      .strip()
      .nullish()
      .catch(null),
  })
  .strip().transform(sanitizeAgentMailActivity)
  .transform(sanitizePhoneActivity);
export type EgressRecord = z.infer<typeof egressRecordSchema>;

export const AUDIT_STATUSES = ["started", "succeeded", "failed", "cancelled", "timed_out", "blocked", "unknown"] as const;
export type AuditStatus = (typeof AUDIT_STATUSES)[number];

const auditBase = {
  event_id: z.string().min(1).max(64),
  sequence: z.number().int().nonnegative(),
  /** Unix milliseconds on the box. */
  occurred_at: z.number().finite(),
  status: z.enum(AUDIT_STATUSES).catch("unknown"),
  action: z.string().max(64).default(""),
  run_id: z.string().max(128).nullish(),
  session_key: z.string().max(200).nullish(),
  agent_id: z.string().max(64).nullish(),
};

export const toolActionRecordSchema = z
  .object({
    source: z.literal("tool_action"),
    tool_name: z.string().max(120).default(""),
    tool_call_id: z.string().min(1).max(200),
    ...auditBase,
  })
  .strip();
export type ToolActionRecord = z.infer<typeof toolActionRecordSchema>;

export const agentRunRecordSchema = z
  .object({
    source: z.literal("agent_run"),
    ...auditBase,
    run_id: z.string().min(1).max(128),
    /** What started the run (`heartbeat`, `user`, ...), when the box could read it. */
    trigger: z.string().max(32).nullish().catch(null),
    /**
     * The first line of what the run was asked (the box's `run-titles.ts`), for the timeline's
     * hover. Text a person wrote; the owner decided run titles may reach the console (agent-stats.md).
     */
    title: z.string().max(120).nullish().catch(null),
  })
  .strip();
export type AgentRunRecord = z.infer<typeof agentRunRecordSchema>;

export const AI_SEVERITIES = ["low", "medium", "high"] as const;
export type AiSeverity = (typeof AI_SEVERITIES)[number];

export const aiReviewRecordSchema = z
  .object({
    source: z.literal("ai_review"),
    finding_id: z.string().min(1).max(64),
    /** Unix seconds on the box. */
    ts: z.number().finite(),
    vm_id: z.string().max(64).nullish(),
    /** `review`: the near-real-time pass; `scan`: the periodic one over everything on disk. */
    kind: z.enum(["review", "scan"]),
    severity: z.enum(AI_SEVERITIES),
    category: z.enum(AI_CATEGORIES).catch("unusual_destination"),
    /** One sentence from a language model; absent with a decision model like Jev. */
    explanation: z.string().max(300).nullish(),
    hosts: z.array(z.string().max(253)).max(20).default([]),
    flow_ids: z.array(z.string().max(64)).max(50).default([]),
    model: z.string().max(100).nullish(),
  })
  .strip();
export type AiReviewRecord = z.infer<typeof aiReviewRecordSchema>;

/**
 * One OpenConnector run, already redacted by the runtime: which app action, how long it took and
 * whether it worked. Never an input, an output or a credential.
 */
export const connectorRunRecordSchema = z
  .object({
    source: z.literal("connector_run"),
    run_id: z.string().min(1).max(128),
    /** Unix seconds on the box. */
    ts: z.number().finite(),
    vm_id: z.string().max(64).nullish(),
    service: z.string().max(64).default(""),
    action_id: z.string().max(160).default(""),
    /** Which runtime surface made the call: `mcp`, `http` or `web`. Not an end-user identity. */
    caller: z.string().max(16).nullish(),
    ok: z.boolean(),
    duration_ms: z.number().int().nullish(),
    error_code: z.string().max(64).nullish(),
  })
  .strip();
export type ConnectorRunRecord = z.infer<typeof connectorRunRecordSchema>;

/**
 * One app call as the firewall's connector gate decided it (docs/plans/connector-inspection.md §6):
 * which agent, app, connection and action (or method and path for a proxy call), what was decided
 * and by which rule, and how it ended. Metadata only, never an input or a result. A call that ran
 * carries the runtime's run id and is merged with that run's `connector_run` record into one row.
 */
export const connectorCallRecordSchema = z
  .object({
    source: z.literal("connector_call"),
    id: z.string().min(1).max(64),
    /** Unix seconds on the box. */
    ts: z.number().finite(),
    vm_id: z.string().min(1).max(64),
    /** `mcp_server`: a call to one of the organization's MCP servers; `mcp_proxy`: one to a server an agent added itself (`path` holds the JSON-RPC method, `action_id` the tool). */
    route: z.enum(["mcp", "http", "proxy", "mcp_server", "mcp_proxy"]),
    /** An app's id, or `mcp:<host>` for an MCP server, which a long host name makes long. */
    service: z.string().max(270).nullish(),
    connection_id: z.string().max(100).nullish(),
    action_id: z.string().max(240).nullish(),
    operation: z.enum(["read", "write", "destructive"]).nullish().catch(null),
    method: z.string().max(8).nullish(),
    path: z.string().max(300).nullish(),
    decision: z.enum(["allowed", "asked", "blocked", "held"]),
    by: z.enum(["app_rule", "content_rule", "default", "gate"]).catch("gate"),
    rule: z.string().max(200).nullish(),
    /** The Integrations rule's id when `by` is `app_rule` (docs/plans/rule-metrics.md). Absent on older firewalls. */
    rule_id: z.string().max(64).nullish().catch(null),
    run_id: z.string().max(128).nullish(),
    ok: z.boolean().nullish(),
    http_status: z.number().int().nullish(),
    duration_ms: z.number().int().nullish(),
    error_code: z.string().max(64).nullish(),
    /** A held call someone sent on: it ran now, and this is its result. */
    released: z.boolean().optional(),
    /** The line of the same call that asked or was held: this row takes its place. */
    follows: z.string().min(1).max(64).optional(),
  })
  .strip();
export type ConnectorCallRecord = z.infer<typeof connectorCallRecordSchema>;

/**
 * One accepted SSH login, read off sshd's own journal by the box
 * (`rust/bins/vm-agent/src/boxside/ssh.rs`, `rust/bins/mitm-agent/src/core/ssh.rs`).
 *
 * Both box roles may ship it, which is the point: a rescue session on the firewall box is the one
 * that reads the organisation's channel tokens and model keys. The fingerprint is sshd's
 * spelling, so it can be matched against the grant that installed the key — and a session opened
 * with a key no grant installed is reported exactly the same way.
 */
export const sshLoginRecordSchema = z
  .object({
    source: z.literal("ssh_login"),
    login_id: z.string().min(1).max(64),
    /** Unix seconds on the box. */
    ts: z.number().finite(),
    user: z.string().max(64).default(""),
    fingerprint: z.string().max(120).default(""),
    from_ip: z.string().max(64).default(""),
  })
  .strip();
export type SshLoginRecord = z.infer<typeof sshLoginRecordSchema>;

/**
 * One inbound webhook delivery, from the firewall's ingress (`rust/bins/mitm-agent/src/core/ingress.rs`,
 * `docs/plans/webhooks.md`). Metadata only, like every other record here: never the body, never a
 * header value, never the token. A webhook body is someone's email or someone's ticket, and it
 * must not end up in our database.
 *
 * There is deliberately no sender address. Caddy on the firewall only ever sees the proxy box, so
 * the one address available is the wrong one, and a wrong address on a security page is worse than
 * none (plan §3.3). `arrived` says how it got here instead.
 */
export const WEBHOOK_VERDICTS = ["delivered", "refused", "rate_limited", "too_large", "unknown_hook", "needs_setup", "agent_unreachable", "listener_refused"] as const;
export type WebhookVerdict = (typeof WEBHOOK_VERDICTS)[number];

export const webhookRecordSchema = z
  .object({
    source: z.literal("webhook"),
    delivery_id: z.string().min(1).max(64),
    ts: z.number().finite(),
    hook_id: z.string().max(64).default(""),
    hook_name: z.string().max(120).default(""),
    verdict: z.enum(WEBHOOK_VERDICTS),
    reason: z.string().max(200).nullish(),
    target_vm_id: z.string().max(64).nullish(),
    forward_status: z.number().int().nullish(),
    bytes: z.number().int().nonnegative().default(0),
    duration_ms: z.number().int().nullish(),
    arrived: z.literal("via proxy").nullish(),
  })
  .strip()
  .transform(sanitizePhoneActivity);
export type WebhookRecord = z.infer<typeof webhookRecordSchema>;

/** A delivery is `allowed`; everything else is a refusal and reads as `blocked`. */
export const WEBHOOK_VERDICT_TO_STATUS: Record<WebhookVerdict, ActivityStatus> = {
  delivered: "allowed",
  refused: "blocked",
  rate_limited: "blocked",
  too_large: "blocked",
  unknown_hook: "blocked",
  needs_setup: "blocked",
  agent_unreachable: "blocked",
  listener_refused: "blocked",
};

/**
 * A content rule that acted on a message (docs/plans/firewall-content-rules.md §5.3), from the
 * firewall's audit file: which rule, on which channel and way, what it did. Never the text, never
 * the reason; the firewall keeps those on its own page. `vm_id` is the agent's, kept only when it
 * is an agent of the same organization.
 */
export const CONTENT_RULE_ACTIONS = ["block", "hold", "log", "released", "dropped"] as const;
export type ContentRuleAction = (typeof CONTENT_RULE_ACTIONS)[number];

export const contentRuleRecordSchema = z
  .object({
    source: z.literal("content_rule"),
    id: z.string().min(1).max(64),
    ts: z.number().finite(),
    rule: z.string().min(1).max(64),
    /** The rule's name when the line was shipped, so the console can label its counts (docs/plans/rule-metrics.md). */
    name: clipped(80).nullish().catch(null),
    channel: z.enum(["telegram", "slack", "email", "web", "webhook", "teamchat", "voice", "apps"]),
    direction: z.enum(["in", "out"]),
    action: z.enum(CONTENT_RULE_ACTIONS),
    vm_id: z.string().max(64).nullish(),
    purpose: z.enum(["meeting", "phone"]).nullish(),
    /** The rule's policy: the AI found it, or could not run and the rule acted (fail closed). */
    ai: z.enum(["found", "failed"]).nullish(),
  })
  .strip();
export type ContentRuleRecord = z.infer<typeof contentRuleRecordSchema>;

/** A stopped message reads as blocked, a held one as asked; a log-only hit or a Send as allowed. */
export const CONTENT_ACTION_TO_STATUS: Record<ContentRuleAction, ActivityStatus> = {
  block: "blocked",
  hold: "asked",
  log: "allowed",
  released: "allowed",
  dropped: "blocked",
};

/**
 * One incoming email the firewall's email rules held back (docs/features/email-rules.md): which
 * provider and why. Never the sender, the domain, the subject or the message; the firewall keeps
 * the domains on its own summary. Counted for "Everyone else" on Security rules
 * (docs/plans/rule-metrics.md).
 */
export const emailHeldRecordSchema = z
  .object({
    source: z.literal("email_held"),
    id: z.string().min(1).max(64),
    ts: z.number().finite(),
    direction: z.literal("in").default("in"),
    provider: z.enum(["agentmail", "gmail"]).catch("agentmail"),
    reason: z.string().max(64).default(""),
  })
  .strip();
export type EmailHeldRecord = z.infer<typeof emailHeldRecordSchema>;

/**
 * One call an agent made to the organization's brain (docs/plans/gbrain.md §10), from GBrain's own
 * admin event stream, which is already redacted: the operation, how long it took, whether it
 * worked. Never the arguments, never a page. `agent_vm_id` comes from the token name the brain's
 * gate used for the call (`cc-<vmId>`); the ingest keeps it only when it is an agent of the same
 * organization.
 */
export const brainCallRecordSchema = z
  .object({
    source: z.literal("brain_call"),
    call_id: z.string().min(1).max(64),
    /** Unix seconds on the box. */
    ts: z.number().finite(),
    agent_vm_id: z.string().max(64).nullish(),
    /** An outside AI app's call (T-219): the console's `brain_client.id`. */
    client_id: z.string().max(64).nullish(),
    operation: z.string().max(80).default(""),
    ok: z.boolean(),
    status: z.string().max(32).nullish(),
    duration_ms: z.number().int().nullish(),
  })
  .strip();
export type BrainCallRecord = z.infer<typeof brainCallRecordSchema>;

/**
 * The brain's nightly run (`cc-gbrain-dream`): its status, how long it took, what it touched and
 * what its model calls cost, from GBrain's own per-call usage log. Counts only.
 */
export const brainCycleRecordSchema = z
  .object({
    source: z.literal("brain_cycle"),
    cycle_id: z.string().min(1).max(64),
    /** Unix seconds on the box: when the run finished. */
    ts: z.number().finite(),
    status: z.string().max(32).default("unknown"),
    exit_code: z.number().int().nullish(),
    duration_ms: z.number().int().nullish(),
    cost_usd: z.number().nonnegative().max(10_000).nullish(),
    model_calls: z.number().int().nonnegative().nullish(),
    totals: z.record(z.string().max(64), z.number().finite()).default({}),
  })
  .strip();
export type BrainCycleRecord = z.infer<typeof brainCycleRecordSchema>;

/**
 * A person on the brain's own pages (rust/bins/vm-agent/src/gbrain/pages): they edited a page,
 * imported a zip or exported the brain. What and when, and the firewall's name for their browser;
 * never which page, what it said, or what was in the zip. `count` is how many pages an import added.
 */
export const brainPageRecordSchema = z
  .object({
    source: z.literal("brain_page"),
    event_id: z.string().min(1).max(64),
    /** Unix seconds on the box. */
    ts: z.number().finite(),
    action: z.enum(["edit", "import", "export"]),
    device_id: z.string().max(128).nullish(),
    ok: z.boolean().default(true),
    count: z.number().int().nonnegative().nullish(),
  })
  .strip();
export type BrainPageRecord = z.infer<typeof brainPageRecordSchema>;

// `egressRecordSchema` is last and matches anything with no `source`, so every schema with a
// literal `source` has to come before it or it would never be reached.
export const activityRecordSchema = z.union([toolActionRecordSchema, agentRunRecordSchema, aiReviewRecordSchema, connectorRunRecordSchema, connectorCallRecordSchema, sshLoginRecordSchema, webhookRecordSchema, contentRuleRecordSchema, emailHeldRecordSchema, brainCallRecordSchema, brainCycleRecordSchema, brainPageRecordSchema, egressRecordSchema]);
export type ActivityRecord = z.infer<typeof activityRecordSchema>;

export const ACTIVITY_MAX_RECORDS = 500;
export const ACTIVITY_MAX_BODY_BYTES = 512 * 1024;

export const ingestActivityInputSchema = z.object({
  records: z.array(activityRecordSchema).min(1).max(ACTIVITY_MAX_RECORDS),
});
export type IngestActivityInput = z.infer<typeof ingestActivityInputSchema>;

/**
 * The envelope only. Each record is checked on its own by `parseActivityRecord`, so one record the
 * schema does not take costs that record and not the other 199 shipped with it: the firewall drops
 * a batch it gets a 400 for, and those rows are gone.
 */
export const ingestActivityBatchSchema = z.object({
  records: z.array(z.unknown()).min(1).max(ACTIVITY_MAX_RECORDS),
});

const SCHEMA_BY_SOURCE: Record<string, z.ZodType<ActivityRecord>> = {
  egress: egressRecordSchema,
  tool_action: toolActionRecordSchema,
  agent_run: agentRunRecordSchema,
  ai_review: aiReviewRecordSchema,
  connector_run: connectorRunRecordSchema,
  connector_call: connectorCallRecordSchema,
  ssh_login: sshLoginRecordSchema,
  webhook: webhookRecordSchema,
  content_rule: contentRuleRecordSchema,
  email_held: emailHeldRecordSchema,
  brain_call: brainCallRecordSchema,
  brain_cycle: brainCycleRecordSchema,
  brain_page: brainPageRecordSchema,
};

/** Where a record failed and how, never what it held: safe to log and to send back to the box. */
export interface RecordIssue {
  path: string;
  code: string;
}

export function issuePath(prefix: string, path: readonly PropertyKey[]): string {
  return path.reduce<string>((acc, k) => (typeof k === "number" ? `${acc}[${k}]` : `${acc}.${String(k)}`), prefix);
}

/**
 * One record against the schema of its own `source` (none means egress). Picking the schema first,
 * rather than trying the union, is what makes the issue name the field that failed instead of
 * "matched none of nine schemas".
 */
/** Every source the activity path reads into `agent_activity` (no `source` means egress). */
export const ACTIVITY_SOURCES: readonly string[] = Object.keys(SCHEMA_BY_SOURCE);

export function parseActivityRecord(raw: unknown, index: number): { ok: true; record: ActivityRecord } | { ok: false; issue: RecordIssue } {
  const prefix = `records[${index}]`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, issue: { path: prefix, code: "invalid_type" } };
  const source = (raw as { source?: unknown }).source ?? "egress";
  const schema = typeof source === "string" && Object.hasOwn(SCHEMA_BY_SOURCE, source) ? SCHEMA_BY_SOURCE[source] : null;
  if (!schema) return { ok: false, issue: { path: `${prefix}.source`, code: "invalid_value" } };
  const parsed = schema.safeParse(raw);
  if (parsed.success) return { ok: true, record: parsed.data };
  const first = parsed.error.issues[0];
  return { ok: false, issue: { path: issuePath(prefix, first?.path ?? []), code: first?.code ?? "invalid" } };
}

/** Which sources each box role may ship. */
export const SOURCES_BY_ROLE: Record<string, readonly string[]> = {
  // `ssh_login` is on both: either box kind can be opened for a rescue session, and each reports
  // its own sshd journal.
  mitm: ["egress", "ai_review", "connector_run", "connector_call", "ssh_login", "webhook", "content_rule", "email_held"],
  openclaw: ["tool_action", "agent_run", "ssh_login"],
  // The organization's brain: its agents' calls, its nightly run, and its own SSH logins.
  gbrain: ["brain_call", "brain_cycle", "brain_page", "ssh_login"],
};

/** How long network rows are kept. The daily retention job deletes older ones. */
export const ACTIVITY_RETENTION_DAYS = 30;

/**
 * How long routine network rows (`detail.routine`: model calls and channel polling, see
 * `isRoutineRecord`) are kept. They are counted in the rollups when they come in, so the counts
 * keep them after the rows are gone; only the Network list loses them.
 */
export const ROUTINE_ACTIVITY_RETENTION_DAYS = 3;

export type ActivityStatus = "allowed" | "blocked" | "asked";

export const EFFECT_TO_STATUS: Record<EgressEffect, ActivityStatus> = {
  allow: "allowed",
  tunnel: "allowed",
  residential: "allowed",
  block: "blocked",
  drop: "blocked",
  require_permission: "asked",
};

/**
 * The verdict one egress record gets in Activity.
 *
 * The effect alone is not enough for a residential flow. `residential` says where the connection
 * was sent, not whether it arrived, and the exit is **fail-closed** by design: a rule whose exit
 * is unreachable, out of data or refused by the provider leaves a record carrying an `error` and
 * no connection at all. Mapping that to `allowed` put a green tick on a request that never
 * happened, with the reason readable only in the message.
 *
 * Scoped to `residential` on purpose. An `allow` record with an error is a request that DID leave
 * and whose far end then failed, which is not the firewall blocking anything and should stay
 * green.
 */
export function egressStatus(record: Pick<EgressRecord, "effect" | "error">): ActivityStatus {
  if (record.effect === "residential" && record.error) return "blocked";
  return EFFECT_TO_STATUS[record.effect];
}
