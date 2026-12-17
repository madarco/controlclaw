import { brainClientLabels } from "@/app/(brain)/lib/brain-clients.server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { isBoxOwnCall, isRoutineRecord } from "@controlclaw/console-ui/lib/managed-egress";
import { db, cuid } from "@/lib/db";
import { agentActivity } from "@/lib/db/schema/activity";
import { vm } from "@/lib/db/schema/vm";
import { egressAiSettings } from "@/lib/db/schema/mitm";
import { recordEgressProblems } from "@/app/(problems)/lib/problems.server";
import { sendFindingReviews, startFindingReviews } from "@/app/(mitm)/lib/log-review-investigate.server";
import { notifyFindings } from "@/app/(mitm)/lib/log-review-notify.server";
import { emit } from "@/lib/events";
import { authenticateVm } from "@/app/(vm)/lib/vm-auth";
import { splitBySink } from "@/app/(vm)/lib/activity-sinks";
import { bumpRuleHourly, bumpRuleHourlyFromActivity } from "@/app/(security)/lib/rule-metrics.server";
import { hitFromCall } from "@/app/(security)/lib/rule-metrics";
import { bumpEgressHourly } from "@/app/(mitm)/lib/firewall-stats.server";
import { contentActivityLine } from "@/app/(security)/lib/content-rules.words";
import { catalogProvider, serviceName } from "@/app/(integrations)/lib/connector-catalog";
import {
  ACTIVITY_MAX_BODY_BYTES,
  ACTIVITY_RETENTION_DAYS,
  AI_CATEGORY_LABEL,
  egressStatus,
  SOURCES_BY_ROLE,
  ingestActivityBatchSchema,
  parseActivityRecord,
  type RecordIssue,
  type ActivityRecord,
  type AgentRunRecord,
  type AiReviewRecord,
  type BrainCallRecord,
  type BrainCycleRecord,
  type BrainPageRecord,
  type ConnectorCallRecord,
  type ConnectorRunRecord,
  type EgressRecord,
  type SshLoginRecord,
  type ToolActionRecord,
  type WebhookRecord,
  type ContentRuleRecord,
  type EmailHeldRecord,
  CONTENT_ACTION_TO_STATUS,
  WEBHOOK_VERDICT_TO_STATUS,
} from "@/app/(activity)/lib/activity-ingest.schema";

/**
 * Activity ingest (docs/plans/permission-requests-and-observability.md §3 and §5). The org's
 * mitm box ships its proxy traffic log here (Network view); each OpenClaw box ships its audit
 * ledger (Tools and Runs views). Rows land in `agent_activity`. At-least-once on the box side,
 * idempotent here through the unique (organization_id, dedupe_key) index: egress rows are
 * insert-once, tool/run rows are upserted so a `finished` event updates the `started` row.
 * Metadata only: the schema strips anything else.
 */

async function auth(request: Request) {
  try {
    const { vm } = await authenticateVm(request);
    return { organizationId: vm.organizationId, vmId: vm.id, role: vm.role };
  } catch {
    return null;
  }
}

const MAX_SUMMARY = 200;
const FUTURE_SKEW_MS = 5 * 60 * 1000;

/** Box clocks drift; keep a row inside the retention window and never in the future. */
function clampOccurredAt(tsSeconds: number, now: number): Date {
  const oldest = now - ACTIVITY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const ms = Math.min(Math.max(tsSeconds * 1000, oldest), now + FUTURE_SKEW_MS);
  return new Date(ms);
}

function summarize(r: EgressRecord): string {
  const method = r.method?.toUpperCase();
  const target = r.path && r.path !== "/" ? `${r.host}${r.path}` : r.host || "(unknown host)";
  const line = method ? `${method} ${target}` : r.port ? `${target}:${r.port}` : target;
  return line.length > MAX_SUMMARY ? `${line.slice(0, MAX_SUMMARY - 1)}…` : line;
}

type Row = typeof agentActivity.$inferInsert;

function clampMs(ms: number, now: number): Date {
  return clampOccurredAt(ms / 1000, now);
}

function toolRow(r: ToolActionRecord, organizationId: string, vmId: string, now: number): Row {
  const name = r.tool_name || "tool";
  return {
    id: cuid(),
    organizationId,
    vmId,
    source: "tool_action",
    status: r.status,
    occurredAt: clampMs(r.occurred_at, now),
    startedAt: clampMs(r.occurred_at, now),
    summary: name.length > MAX_SUMMARY ? `${name.slice(0, MAX_SUMMARY - 1)}…` : name,
    detail: {
      toolName: r.tool_name || null,
      toolCallId: r.tool_call_id,
      runId: r.run_id ?? null,
      sessionKey: r.session_key ?? null,
      agentId: r.agent_id ?? null,
      action: r.action || null,
      eventId: r.event_id,
    },
    dedupeKey: `tool:${r.tool_call_id}`,
  };
}

/** What starts a run on a schedule; such a run keeps no title (agent-stats.md). */
const SCHEDULED_TRIGGERS: ReadonlySet<string> = new Set(["heartbeat", "cron"]);

function runRow(r: AgentRunRecord, organizationId: string, vmId: string, now: number): Row {
  return {
    id: cuid(),
    organizationId,
    vmId,
    source: "agent_run",
    status: r.status,
    occurredAt: clampMs(r.occurred_at, now),
    startedAt: clampMs(r.occurred_at, now),
    summary: r.agent_id ? `run · ${r.agent_id}`.slice(0, MAX_SUMMARY) : "run",
    detail: {
      runId: r.run_id,
      sessionKey: r.session_key ?? null,
      ...(r.trigger ? { trigger: r.trigger } : {}),
      // A heartbeat or scheduled job has no title: one its start borrowed from a message is dropped.
      ...(r.title && !SCHEDULED_TRIGGERS.has(r.trigger ?? "") ? { title: r.title } : {}),
      agentId: r.agent_id ?? null,
      action: r.action || null,
      eventId: r.event_id,
    },
    dedupeKey: `run:${r.run_id}`,
  };
}

function aiReviewRow(r: AiReviewRecord, organizationId: string, now: number): Row {
  const label = AI_CATEGORY_LABEL[r.category];
  const where = r.hosts.length ? ` · ${r.hosts.slice(0, 3).join(", ")}${r.hosts.length > 3 ? ` +${r.hosts.length - 3}` : ""}` : "";
  const line = `${label}${where}`;
  return {
    id: cuid(),
    organizationId,
    vmId: r.vm_id ?? null,
    source: "ai_review",
    status: r.severity,
    occurredAt: clampOccurredAt(r.ts, now),
    summary: line.length > MAX_SUMMARY ? `${line.slice(0, MAX_SUMMARY - 1)}…` : line,
    detail: {
      kind: r.kind,
      category: r.category,
      explanation: r.explanation ?? null,
      hosts: r.hosts,
      flowIds: r.flow_ids,
      model: r.model ?? null,
    },
    dedupeKey: `ai:${r.finding_id}`,
  };
}

/**
 * One OpenConnector run. The status words are the audit ones the Tools and Runs views already
 * use, so the Activity page's three filter slots need no new vocabulary. The summary reads
 * `github.create_issue`, and the detail carries what the console shows next to it.
 */
function connectorRunRow(r: ConnectorRunRecord, organizationId: string, proxyVmId: string, vmId: string | null, now: number): Row {
  const line = r.action_id || r.service || "app action";
  const detail = {
    service: r.service || null,
    ...appOf(r.service),
    actionId: r.action_id || null,
    caller: r.caller ?? null,
    durationMs: r.duration_ms ?? null,
    // Only when there is one: a run that worked must not wipe the code the gate gave its result.
    ...(r.error_code ? { errorCode: r.error_code } : {}),
    ok: r.ok,
    proxyVmId,
  };
  return {
    id: cuid(),
    organizationId,
    // The agent that made the call, as the firewall resolved it from the runtime token, when it is
    // one of this organization's. Null for a call made with something other than an agent's token.
    vmId,
    source: "connector_run",
    status: connectorStatus(detail),
    occurredAt: clampOccurredAt(r.ts, now),
    summary: line.length > MAX_SUMMARY ? `${line.slice(0, MAX_SUMMARY - 1)}…` : line,
    detail,
    dedupeKey: `connector:${r.run_id}`,
  };
}

/**
 * One app call as the connector gate decided it (docs/plans/connector-inspection.md §6). A call
 * that ran has the runtime's run id and the same key as that run's `connector_run` row, so the two
 * become one row whichever arrives first (`writeConnectorRows`). A call that never ran (blocked,
 * asked, held) has a row of its own.
 */
function connectorCallRow(r: ConnectorCallRecord, organizationId: string, proxyVmId: string, vmId: string | null, now: number): Row {
  // An MCP server's call (`route: "mcp_server"`): the tool, or the JSON-RPC method the gate refused.
  const mcp = r.route === "mcp_server" || r.route === "mcp_proxy";
  const what = r.action_id || (mcp ? r.path : r.method && r.path ? `${r.method} ${r.path}` : null) || r.service || (mcp ? "MCP call" : "app action");
  const detail = {
    service: r.service ?? null,
    ...appOf(r.service),
    actionId: r.action_id ?? null,
    method: r.method ?? null,
    path: r.path ?? null,
    operation: r.operation ?? null,
    connectionId: r.connection_id ?? null,
    route: r.route,
    decision: r.decision,
    by: r.by,
    rule: r.rule ?? null,
    ...(r.rule_id && r.by === "app_rule" ? { ruleId: r.rule_id } : {}),
    httpStatus: r.http_status ?? null,
    // Only when there are: a null here would wipe the run's own in the merge.
    ...(r.duration_ms !== null && r.duration_ms !== undefined ? { durationMs: r.duration_ms } : {}),
    ...(r.error_code ? { errorCode: r.error_code } : {}),
    ...(r.ok !== null && r.ok !== undefined ? { ok: r.ok } : {}),
    ...(r.released ? { released: true } : {}),
    // It waited for a person first: approved (an ask) or sent on (a hold). Its first row goes.
    ...(r.follows ? { after: r.released ? "held" : "asked", follows: r.follows } : {}),
    proxyVmId,
  };
  return {
    id: cuid(),
    organizationId,
    vmId,
    source: "connector_run",
    status: connectorStatus(detail),
    occurredAt: clampOccurredAt(r.ts, now),
    summary: what.length > MAX_SUMMARY ? `${what.slice(0, MAX_SUMMARY - 1)}…` : what,
    detail,
    dedupeKey: r.run_id ? `connector:${r.run_id}` : `connector-call:${r.id}`,
  };
}

/** The app's name and home page, as Activity shows them (the catalog is not loaded in the browser). */
function appOf(service: string | null | undefined): { appName?: string; appHome?: string } {
  if (!service) return {};
  // One of the organization's own MCP servers, by the name it was added under.
  if (service.startsWith("mcp:")) return { appName: `${service.slice(4)} (MCP server)` };
  const home = catalogProvider(service)?.home;
  return { appName: serviceName(service), ...(home ? { appHome: home } : {}) };
}

/** An app call's status: the gate's decision first (a stopped result is blocked though it ran), then how the run ended. */
function connectorStatus(d: { decision?: string; ok?: boolean | null }): string {
  if (d.decision === "blocked") return "blocked";
  if (d.decision === "asked" || d.decision === "held") return "asked";
  return d.ok === true ? "succeeded" : d.ok === false ? "failed" : "unknown";
}

/**
 * One agent's call to the organization's brain (docs/plans/gbrain.md §10). The row is the calling
 * agent's, so it shows under that agent; `agentVmId` is the one the ingest checked belongs to this
 * organization (null otherwise), never the box's word alone.
 */
function brainCallRow(
  r: BrainCallRecord,
  organizationId: string,
  brainVmId: string,
  agentVmId: string | null,
  now: number,
  client: { id: string; name: string; person: string | null } | null = null,
): Row {
  const line = `Brain: ${r.operation || "call"}`;
  return {
    id: cuid(),
    organizationId,
    vmId: agentVmId,
    source: "brain_call",
    status: r.ok ? "succeeded" : "failed",
    occurredAt: clampOccurredAt(r.ts, now),
    summary: line.length > MAX_SUMMARY ? `${line.slice(0, MAX_SUMMARY - 1)}…` : line,
    // An outside app's call (T-219) is shown under the person who connected it and the app's name.
    detail: { operation: r.operation || null, durationMs: r.duration_ms ?? null, status: r.status ?? null, brainVmId, ...(client ? { brainClientId: client.id, client: client.name, actor: client.person } : {}) },
    dedupeKey: `brain:${r.call_id}`,
  };
}

/** The sentence a nightly run gets: what it touched, and what it cost. */
function brainCycleSummary(r: Pick<BrainCycleRecord, "status" | "totals" | "cost_usd" | "model_calls">): string {
  const t = r.totals ?? {};
  const parts: string[] = [];
  // `many` is used for every count but 1.
  const add = (key: string, many: string, one = many) => {
    const n = t[key];
    if (typeof n === "number" && n > 0) parts.push(`${n} ${n === 1 ? one : many}`);
  };
  add("pages_extracted", "pages read", "page read");
  add("pages_embedded", "pages indexed", "page indexed");
  // T-217: what the night learned by itself (cc-gbrain-dream).
  add("facts_extracted", "facts found", "fact found");
  add("facts_retired", "old facts retired", "old fact retired");
  add("atoms_written", "short pages from long ones", "short page from a long one");
  add("facts_consolidated", "facts merged", "fact merged");
  add("synth_pages_written", "summaries written", "summary written");
  add("backlinks_added", "links added", "link added");
  const what = parts.length ? parts.join(", ") : "nothing new to do";
  const cost = typeof r.cost_usd === "number" ? ` · $${r.cost_usd < 0.01 && r.cost_usd > 0 ? r.cost_usd.toFixed(4) : r.cost_usd.toFixed(2)}${r.model_calls ? ` in ${r.model_calls} model call${r.model_calls === 1 ? "" : "s"}` : ""}` : "";
  return `Nightly run${r.status === "failed" ? " failed" : ""}: ${what}${cost}`;
}

function brainCycleRow(r: BrainCycleRecord, organizationId: string, brainVmId: string, now: number): Row {
  const failed = r.status === "failed" || (typeof r.exit_code === "number" && r.exit_code !== 0);
  const line = brainCycleSummary({ ...r, status: failed ? "failed" : r.status });
  return {
    id: cuid(),
    organizationId,
    vmId: brainVmId,
    source: "brain_cycle",
    status: failed ? "failed" : "succeeded",
    occurredAt: clampOccurredAt(r.ts, now),
    summary: line.length > MAX_SUMMARY ? `${line.slice(0, MAX_SUMMARY - 1)}…` : line,
    detail: { status: r.status, exitCode: r.exit_code ?? null, durationMs: r.duration_ms ?? null, costUsd: r.cost_usd ?? null, modelCalls: r.model_calls ?? null, totals: r.totals },
    dedupeKey: `brain-cycle:${r.cycle_id}`,
  };
}

const BRAIN_PAGE_ACTION: Record<BrainPageRecord["action"], string> = {
  edit: "edited a page on the brain",
  import: "imported a zip into the brain",
  export: "exported the brain",
};

/**
 * What a person did on the brain's own pages: edited a page, imported or exported. The brain names
 * the browser; who that is comes from the firewall's list of enrolled browsers (`who`, an email the
 * console gave at enrolment), never from the brain. No page, text or file name is in the record.
 */
function brainPageRow(r: BrainPageRecord, organizationId: string, brainVmId: string, who: string | null, now: number): Row {
  const count = r.action === "import" && r.ok && typeof r.count === "number" ? ` (${r.count} ${r.count === 1 ? "page" : "pages"})` : "";
  const line = `${who ?? "Someone"} ${BRAIN_PAGE_ACTION[r.action]}${count}${r.ok ? "" : ", which did not finish"}`;
  return {
    id: cuid(),
    organizationId,
    vmId: brainVmId,
    source: "brain_page",
    status: r.ok ? "succeeded" : "failed",
    occurredAt: clampOccurredAt(r.ts, now),
    summary: line.length > MAX_SUMMARY ? `${line.slice(0, MAX_SUMMARY - 1)}…` : line,
    detail: { action: r.action, deviceId: r.device_id ?? null, who, count: r.count ?? null },
    dedupeKey: `brain-page:${r.event_id}`,
  };
}

/**
 * One SSH login on the box (`app/(ssh)`), from sshd's own journal.
 *
 * Insert-once, and the row is the dedupe ledger rather than the thing anyone reads: what the
 * customer sees is the `ssh.login` event emitted for rows that were actually new, which lands in
 * the Activity page's default view next to the grant that allowed it. Writing the row first is
 * what makes a box's at-least-once shipping idempotent — `emit` has no key of its own.
 */
function sshLoginRow(r: SshLoginRecord, organizationId: string, vmId: string, now: number): Row {
  const who = r.user || "someone";
  const line = `SSH login as ${who}${r.from_ip ? ` from ${r.from_ip}` : ""}`;
  return {
    id: cuid(),
    organizationId,
    vmId,
    source: "ssh_login",
    status: "allowed",
    occurredAt: clampOccurredAt(r.ts, now),
    summary: line.length > MAX_SUMMARY ? `${line.slice(0, MAX_SUMMARY - 1)}…` : line,
    detail: { user: r.user, fingerprint: r.fingerprint, fromIp: r.from_ip },
    dedupeKey: `ssh:${r.login_id}`,
  };
}

/**
 * One inbound webhook delivery (`docs/plans/webhooks.md`). Insert-once, keyed on the firewall's
 * own delivery id.
 *
 * The summary is the line the owner reads on the Activity page, and for a refusal it is the whole
 * point of the feature: "Gmail push, refused, the token was for a different audience". No sender
 * address, because the firewall has none worth printing (plan §3.3).
 */
function webhookRow(r: WebhookRecord, organizationId: string, proxyVmId: string, now: number): Row {
  const name = r.hook_name || r.hook_id || "webhook";
  const line = r.verdict === "delivered" ? name : `${name}, refused${r.reason ? `, ${r.reason}` : ""}`;
  return {
    id: cuid(),
    organizationId,
    // The agent the delivery was pointed at, not the firewall that took it: the customer thinks
    // about this as something arriving at an agent.
    vmId: r.target_vm_id ?? null,
    source: "webhook",
    status: WEBHOOK_VERDICT_TO_STATUS[r.verdict],
    occurredAt: clampOccurredAt(r.ts, now),
    summary: line.length > MAX_SUMMARY ? `${line.slice(0, MAX_SUMMARY - 1)}…` : line,
    detail: {
      hookId: r.hook_id || null,
      hookName: r.hook_name || null,
      verdict: r.verdict,
      reason: r.reason ?? null,
      forwardStatus: r.forward_status ?? null,
      bytes: r.bytes,
      durationMs: r.duration_ms ?? null,
      arrived: r.arrived ?? "via proxy",
      proxyVmId,
    },
    dedupeKey: `webhook:${r.delivery_id}`,
  };
}

/**
 * A content rule that acted on a message (docs/plans/firewall-content-rules.md §5.3). Insert-once,
 * keyed on the firewall's id for the audit line. Metadata only: the text and the rule's reason stay
 * on the firewall's own page.
 */
function contentRuleRow(r: ContentRuleRecord, organizationId: string, proxyVmId: string, agentVmId: string | null, now: number): Row {
  return {
    id: cuid(),
    organizationId,
    // The agent the message was to or from: that is where the owner looks for it.
    vmId: agentVmId,
    source: "content_rule",
    status: CONTENT_ACTION_TO_STATUS[r.action],
    occurredAt: clampOccurredAt(r.ts, now),
    summary: contentActivityLine(r).slice(0, MAX_SUMMARY),
    detail: { rule: r.rule, ...(r.name ? { name: r.name } : {}), channel: r.channel, direction: r.direction, action: r.action, purpose: r.purpose ?? null, ai: r.ai ?? null, proxyVmId },
    dedupeKey: `content:${r.id}`,
  };
}

/** Words for why incoming mail was held back; anything else reads as the firewall's own word. */
const EMAIL_HELD_WHY: Record<string, string> = {
  not_allowed: "the sender is not on the list",
  unauthenticated: "it failed the sender check",
  bad_from: "its sender address could not be read",
  spam: "the mail service marked it as spam",
};

/** Incoming mail the email rules held back: the reason only, never who sent it. */
function emailHeldRow(r: EmailHeldRecord, organizationId: string, proxyVmId: string, now: number): Row {
  const why = EMAIL_HELD_WHY[r.reason] ?? (r.reason ? r.reason.replace(/_/g, " ") : null);
  return {
    id: cuid(),
    organizationId,
    vmId: null,
    source: "email_held",
    status: "blocked",
    occurredAt: clampOccurredAt(r.ts, now),
    summary: `Email held back (${r.provider === "gmail" ? "Gmail" : "AgentMail"})${why ? `: ${why}` : ""}`.slice(0, MAX_SUMMARY),
    detail: { direction: "in", provider: r.provider, reason: r.reason, proxyVmId },
    dedupeKey: `email-held:${r.id}`,
  };
}

/**
 * Telegram's Bot API puts the bot token in the URL path. The proxy already redacts it before
 * shipping; this is the control plane's own guarantee that such a path never lands in a row.
 */
const TELEGRAM_TOKEN_RE = /\/bot\d+:[A-Za-z0-9_-]{20,}(?=\/|$)/g;
export function redactPath(path: string | null | undefined): string | null {
  if (!path) return path ?? null;
  return path.replace(TELEGRAM_TOKEN_RE, "/bot<redacted>");
}

function toRow(input: EgressRecord, organizationId: string, proxyVmId: string, now: number): Row {
  const r: EgressRecord = { ...input, path: redactPath(input.path) ?? undefined };
  const detail: Record<string, unknown> = {
    host: r.host,
    method: r.method ?? null,
    path: r.path ?? null,
    statusCode: r.status ?? null,
    rule: r.rule ?? null,
    // Null when the firewall sends ids and no rule decided; absent on an older firewall, whose labels
    // are the only way to tell its rules (docs/plans/rule-metrics.md).
    ...(r.rule_id !== undefined ? { ruleId: r.rule_id } : {}),
    permissionId: r.permission_id ?? null,
    durationMs: r.duration_ms ?? null,
    bytesIn: r.bytes_in ?? null,
    bytesOut: r.bytes_out ?? null,
    swapped: r.swapped ?? [],
    proxyVmId,
  };
  if (r.managed) detail.managed = r.managed;
  // A firewall gate's sizes in the proxy's order (T-222); older gate records have them the other way round.
  if (r.sizes === "out_is_sent") detail.sizesOutIsSent = true;
  // Out of Activity unless asked (activity.rpc.ts `ROUTINE`): decided here, once, as the firewall decides it.
  if (isRoutineRecord(r)) detail.routine = true;
  if (r.effect === "tunnel") detail.tunnel = true;
  if (r.login) detail.login = r.login;
  if (r.login && r.login_why) detail.loginWhy = r.login_why;
  // Relayed through the org's residential exit: uninspected like a tunnel, and from somewhere
  // else. Both facts belong on the row, because both change what the line means.
  if (r.effect === "residential" || r.exit === "residential") {
    detail.tunnel = true;
    detail.exit = "residential";
    detail.port = r.port ?? null;
    // Which country it was asked for. On a failure this is most of the answer — "nobody in DE
    // answered" reads very differently from "the exit is down".
    if (r.exit_country) detail.exitCountry = r.exit_country;
  }
  if (r.effect === "drop") detail.port = r.port ?? null;
  if (r.error) detail.error = r.error;
  if (r.email) detail.email = r.email;
  if (r.email_reason) detail.emailReason = r.email_reason;
  // Which billing refusal the gateway answered with, so the Network view says which, rather than
  // showing a bare 402 next to an allowance the console still reports as half full. `ok` is for
  // the firewall's eyes only and is dropped here: it is on every successful included call and
  // says nothing the status code does not.
  if (r.included && r.included !== "ok") detail.included = r.included;
  if (r.model_error) detail.modelError = r.model_error;
  if (r.ai) detail.ai = { verdict: r.ai.verdict, category: r.ai.category ?? null, cached: r.ai.cached ?? false, ...(r.ai.by ? { by: r.ai.by } : {}) };
  return {
    id: cuid(),
    organizationId,
    vmId: r.vm_id ?? null,
    source: "egress",
    status: egressStatus(r),
    occurredAt: clampOccurredAt(r.ts, now),
    summary: summarize(r),
    detail,
    dedupeKey: `egress:${r.flow_id}`,
  };
}

export async function POST(request: Request) {
  const ctx = await auth(request);
  if (!ctx) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > ACTIVITY_MAX_BODY_BYTES) {
    return Response.json({ error: "batch too large" }, { status: 413 });
  }
  const text = await request.text();
  if (text.length > ACTIVITY_MAX_BODY_BYTES) {
    return Response.json({ error: "batch too large" }, { status: 413 });
  }

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const envelope = ingestActivityBatchSchema.safeParse(json);
  if (!envelope.success) {
    const first = envelope.error.issues[0];
    const issue: RecordIssue = { path: first?.path.join(".") || "(root)", code: first?.code ?? "invalid" };
    console.warn(`[activity] batch from vm ${ctx.vmId} (${ctx.role}) refused: ${issue.path} ${issue.code}`);
    return Response.json({ error: "Invalid records", issue }, { status: 400 });
  }

  // Each record on its own: keep the ones the schema takes, skip the rest. A batch is up to 200
  // lines of the firewall's traffic log, and the box drops a batch it gets a 400 for, so one
  // record we could not read used to cost every row shipped with it.
  // Sources with a sink of their own (resource samples, the brain's and team chat's counts) are
  // taken out first; the rest is activity.
  const split = splitBySink(envelope.data.records);
  const records: ActivityRecord[] = [];
  let skipped = split.skipped;
  let firstIssue: RecordIssue | null = split.firstIssue;
  for (const { raw, index: i } of split.rest) {
    const r = parseActivityRecord(raw, i);
    if (r.ok) records.push(r.record);
    else {
      skipped++;
      firstIssue ??= r.issue;
    }
  }
  if (firstIssue) {
    // Field path and issue code only: the values are customer traffic metadata.
    console.warn(`[activity] skipped ${skipped} of ${envelope.data.records.length} records from vm ${ctx.vmId} (${ctx.role}); first: ${firstIssue.path} ${firstIssue.code}`);
  }
  if (records.length === 0 && split.batches.length === 0) {
    return Response.json({ error: "Invalid records", skipped, issue: firstIssue }, { status: 400 });
  }

  // Only the org proxy sees traffic, and only an OpenClaw box knows its own tool calls. A box
  // must not write rows of a source it does not own (an OpenClaw box faking "network" rows about
  // itself, a proxy faking tool calls).
  const allowed = SOURCES_BY_ROLE[ctx.role] ?? [];
  const sourceOf = (r: ActivityRecord) => r.source ?? "egress";
  const foreign = records.find((r) => !allowed.includes(sourceOf(r)));
  if (foreign) {
    return Response.json({ error: `a ${ctx.role} box may not ship ${sourceOf(foreign)} activity` }, { status: 403 });
  }
  const foreignSink = split.batches.find((b) => !(b.sink.roles as readonly string[]).includes(ctx.role));
  if (foreignSink) {
    return Response.json({ error: `a ${ctx.role} box may not ship ${foreignSink.sink.source} activity` }, { status: 403 });
  }

  const now = Date.now();
  const egress: Row[] = [];
  const audit: Row[] = [];
  const connector: Row[] = [];
  const agentOf = (id: string | null | undefined) => (id && orgAgents.has(id) ? id : null);
  // Which of the agents a brain names are this organization's. A brain's word about who called it
  // is only a label; a name from another organization, or a box that is not an agent, becomes null.
  const named = [
    ...new Set(
      records.flatMap((r) =>
        r.source === "brain_call" && r.agent_vm_id ? [r.agent_vm_id] : (r.source === "content_rule" || r.source === "connector_run" || r.source === "connector_call") && r.vm_id ? [r.vm_id] : [],
      ),
    ),
  ];
  // The outside apps a brain names, when they are this organization's (a label too, as above).
  const clientIds = [...new Set(records.flatMap((r) => (r.source === "brain_call" && r.client_id ? [r.client_id] : [])))];
  const clients = clientIds.length ? await brainClientLabels(ctx.organizationId, clientIds) : new Map<string, { name: string; person: string | null }>();
  const orgAgents = new Set(
    named.length
      ? (
          await db
            .select({ id: vm.id })
            .from(vm)
            .where(and(eq(vm.organizationId, ctx.organizationId), eq(vm.role, "openclaw"), inArray(vm.id, named)))
        ).map((v) => v.id)
      : [],
  );
  // AI Log Review off: an older firewall still reviews while the AI Firewall is on (it runs both
  // together), so its findings are dropped here and the switch holds on every firewall.
  const logReviewOn = records.some((r) => r.source === "ai_review")
    ? (await db.query.egressAiSettings.findFirst({ where: eq(egressAiSettings.organizationId, ctx.organizationId), columns: { logReviewEnabled: true } }))?.logReviewEnabled === true
    : false;
  // Who used the brain's pages: the firewall's enrolled browsers, by the id the brain names.
  const browsers = records.some((r) => r.source === "brain_page")
    ? new Map(
        (
          (
            await db.query.vm.findFirst({
              where: and(eq(vm.organizationId, ctx.organizationId), eq(vm.role, "mitm")),
              columns: { access: true },
            })
          )?.access?.devices ?? []
        ).map((d) => [d.deviceId, d.email ?? d.label] as const),
      )
    : new Map<string, string>();
  for (const r of records) {
    if (r.source === "tool_action") audit.push(toolRow(r, ctx.organizationId, ctx.vmId, now));
    else if (r.source === "agent_run") audit.push(runRow(r, ctx.organizationId, ctx.vmId, now));
    else if (r.source === "ai_review") {
      if (logReviewOn) egress.push(aiReviewRow(r, ctx.organizationId, now));
    }
    // Upserted like the audit rows, not insert-once: the shipper's cursor overlaps by design and
    // the runtime can add a completion time to a run it already reported.
    else if (r.source === "connector_run") connector.push(connectorRunRow(r, ctx.organizationId, ctx.vmId, agentOf(r.vm_id), now));
    else if (r.source === "connector_call") connector.push(connectorCallRow(r, ctx.organizationId, ctx.vmId, agentOf(r.vm_id), now));
    // Insert-once, with the egress rows: a login happened or it did not, and nothing about it is
    // ever updated later.
    else if (r.source === "ssh_login") egress.push(sshLoginRow(r, ctx.organizationId, ctx.vmId, now));
    // Insert-once with the egress rows: a delivery happened or it did not, and the firewall ships
    // at-least-once, so the dedupe key is what keeps a re-read of a rotated log idempotent.
    else if (r.source === "webhook") egress.push(webhookRow(r, ctx.organizationId, ctx.vmId, now));
    // Insert-once: a rule acted once; the firewall ships its audit file at-least-once.
    else if (r.source === "content_rule") egress.push(contentRuleRow(r, ctx.organizationId, ctx.vmId, r.vm_id && orgAgents.has(r.vm_id) ? r.vm_id : null, now));
    // Insert-once: a call or a night's run happened once, and the box ships at-least-once.
    else if (r.source === "brain_call") {
      const c = r.client_id ? clients.get(r.client_id) : undefined;
      egress.push(brainCallRow(r, ctx.organizationId, ctx.vmId, r.agent_vm_id && orgAgents.has(r.agent_vm_id) ? r.agent_vm_id : null, now, c && r.client_id ? { id: r.client_id, ...c } : null));
    }
    else if (r.source === "brain_cycle") egress.push(brainCycleRow(r, ctx.organizationId, ctx.vmId, now));
    else if (r.source === "brain_page") egress.push(brainPageRow(r, ctx.organizationId, ctx.vmId, (r.device_id && browsers.get(r.device_id)) || null, now));
    // Insert-once: a message was held back once; the firewall ships its traffic log at-least-once.
    else if (r.source === "email_held") egress.push(emailHeldRow(r, ctx.organizationId, ctx.vmId, now));
    // The box's own calls to ControlClaw and its backups, from a firewall on the Python proxy (the
    // Rust one records none): not stored, so not shown or counted anywhere.
    else if (isBoxOwnCall(r)) continue;
    else egress.push(toRow(r, ctx.organizationId, ctx.vmId, now));
  }
  const sinkRecords = split.batches.reduce((n, b) => n + b.records.length, 0);
  const total = egress.length + audit.length + connector.length + sinkRecords;
  let accepted = 0;

  if (egress.length > 0) {
    // Insert-once rows (egress and AI findings). A batch may repeat a flow_id (the box re-read a rotated file); keep the first occurrence
    // so the single insert never trips its own unique index.
    const unique = new Map<string, Row>();
    for (const row of egress) if (!unique.has(row.dedupeKey)) unique.set(row.dedupeKey, row);
    // The hourly rollup (the Firewall Overview's 7 days and month) counts only the rows this insert
    // really added, in the same transaction, so a batch the box sends twice counts once.
    const inserted = await db.transaction(async (tx) => {
      const rows = await tx
        .insert(agentActivity)
        .values([...unique.values()])
        .onConflictDoNothing({ target: [agentActivity.organizationId, agentActivity.dedupeKey] })
        .returning({
          id: agentActivity.id,
          source: agentActivity.source,
          status: agentActivity.status,
          occurredAt: agentActivity.occurredAt,
          vmId: agentActivity.vmId,
          summary: agentActivity.summary,
          detail: agentActivity.detail,
          dedupeKey: agentActivity.dedupeKey,
        });
      await bumpEgressHourly(tx, ctx.organizationId, rows);
      // Matches per Security rule (docs/plans/rule-metrics.md), from the same rows.
      await bumpRuleHourlyFromActivity(tx, ctx.organizationId, rows);
      return rows;
    });
    accepted += inserted.length;
    // Somebody logged into a box. Worth an event of its own, not only a row: this is the line
    // the owner reads on the Activity page, and it must be there whether or not a grant of ours
    // put the key on that box. Emitted only for rows actually inserted, so a re-shipped record
    // does not report the same session twice.
    for (const row of inserted) {
      if (!row.dedupeKey?.startsWith("ssh:")) continue;
      await emit({
        type: "ssh.login",
        organizationId: ctx.organizationId,
        payload: {
          vmId: row.vmId,
          user: row.detail.user ?? null,
          fingerprint: row.detail.fingerprint ?? null,
          fromIp: row.detail.fromIp ?? null,
        },
      });
    }
    // AI Log Review's new findings, emailed to whoever the org picked. It never throws, and a batch
    // with findings is rare (a low one is posted once an hour per agent and host).
    // Model refusals and the calls that got through after them (docs/features/problems.md). Only
    // rows really inserted, so a batch the firewall ships twice counts once. Never throws.
    const traffic = inserted.filter((row) => row.source === "egress");
    if (traffic.length) await recordEgressProblems(ctx.organizationId, traffic);
    const findings = inserted.filter((row) => row.source === "ai_review");
    if (findings.length) {
      // Each gets its host lookups; a medium or high one waits for its investigation before it is
      // emailed (docs/plans/ai-log-review-agent.md). Never throws: the shipper is waiting.
      const started = await startFindingReviews(ctx.organizationId, findings).catch((error) => {
        console.error("[log-review] could not create the finding reviews", { organizationId: ctx.organizationId, error: (error as Error)?.name });
        return { readyNow: findings, ids: [] as string[] };
      });
      if (started.readyNow.length) await notifyFindings(ctx.organizationId, started.readyNow);
      await sendFindingReviews(ctx.organizationId, started.ids);
    }
    // An Ask the AI approved under a rule's policy is a decision like a person's: log it once,
    // for the row actually inserted (a re-shipped record is a duplicate and emits nothing).
    for (const row of inserted) {
      const ai = row.detail.ai as { by?: string; category?: string | null } | undefined;
      if (ai?.by !== "ai") continue;
      await emit({
        type: "permission.approved",
        organizationId: ctx.organizationId,
        payload: {
          title: row.summary,
          vmId: row.vmId,
          kind: "access",
          resolvedBy: "ai",
          rule: row.detail.rule ?? null,
          permissionId: row.detail.permissionId ?? null,
          source: "egress",
        },
      });
    }
  }

  if (connector.length > 0) accepted += await writeConnectorRows(connector);

  if (audit.length > 0) {
    // started → finished for one tool call / run share a key: keep the latest per key in the
    // batch (Postgres refuses two conflicting rows in one INSERT), then let a newer record
    // overwrite an older row and never the other way round.
    // The row keeps the earliest start of its records, so a started and a finished event shipped in
    // one batch still give the timeline both ends.
    const latest = new Map<string, Row>();
    for (const row of audit) {
      const prev = latest.get(row.dedupeKey);
      const startedAt = prev?.startedAt && row.startedAt && prev.startedAt < row.startedAt ? prev.startedAt : row.startedAt;
      // A run's title, from whichever record of the batch has one, unless one says it is scheduled.
      const scheduled = [row.detail?.trigger, prev?.detail?.trigger].some((t) => SCHEDULED_TRIGGERS.has(String(t ?? "")));
      const title = scheduled ? undefined : (row.detail?.title ?? prev?.detail?.title);
      const withTitle = (d: Row["detail"]) => {
        const rest: Record<string, unknown> = { ...(d ?? {}) };
        delete rest.title;
        return title ? { ...rest, title } : rest;
      };
      if (!prev || prev.occurredAt <= row.occurredAt) latest.set(row.dedupeKey, { ...row, startedAt, detail: withTitle(row.detail) });
      else {
        prev.startedAt = startedAt;
        prev.detail = withTitle(prev.detail);
      }
    }
    const written = await db
      .insert(agentActivity)
      .values([...latest.values()])
      .onConflictDoUpdate({
        target: [agentActivity.organizationId, agentActivity.dedupeKey],
        set: {
          status: sql`excluded.status`,
          occurredAt: sql`excluded.occurred_at`,
          // A run's title is kept when a later record of it comes without one (a box that could not
          // read it that time).
          detail: sql`case when ${agentActivity.detail} ? 'title' and not (excluded.detail ? 'title') and coalesce(excluded.detail->>'trigger', '') not in ('heartbeat', 'cron') then excluded.detail || jsonb_build_object('title', ${agentActivity.detail}->'title') else excluded.detail end`,
        },
        // Only this box's own row: a key shipped by another box of the organization is left alone.
        setWhere: sql`excluded.occurred_at >= ${agentActivity.occurredAt} and ${agentActivity.vmId} is not distinct from excluded.vm_id`,
      })
      .returning({ id: agentActivity.id });
    accepted += written.length;
    // The start only ever moves earlier, whichever record arrives last: a `started` event shipped
    // after its `finished` one (a resent batch) is older, so the upsert above leaves the row alone,
    // and its start is set here. Only runs and tool calls have one.
    const starts = [...latest.values()].filter((r) => r.startedAt);
    if (starts.length) {
      const pairs = sql.join(
        starts.map((r) => sql`(${r.dedupeKey}, ${r.startedAt!.toISOString()}::timestamp)`),
        sql`, `,
      );
      await db.execute(sql`
        update ${agentActivity} set started_at = v.started_at
        from (values ${pairs}) as v(dedupe_key, started_at)
        where ${agentActivity.organizationId} = ${ctx.organizationId}
          and ${agentActivity.vmId} = ${ctx.vmId}
          and ${agentActivity.dedupeKey} = v.dedupe_key
          and (${agentActivity.startedAt} is null or ${agentActivity.startedAt} > v.started_at)`);
    }
    // Same for a run's title: an older record that has one (the newer could not read it) still
    // gives it to a row that has none.
    const titled = [...latest.values()].filter((r) => r.source === "agent_run" && typeof r.detail?.title === "string");
    if (titled.length) {
      const pairs = sql.join(
        titled.map((r) => sql`(${r.dedupeKey}, ${r.detail!.title as string})`),
        sql`, `,
      );
      await db.execute(sql`
        update ${agentActivity} set detail = ${agentActivity.detail} || jsonb_build_object('title', v.title)
        from (values ${pairs}) as v(dedupe_key, title)
        where ${agentActivity.organizationId} = ${ctx.organizationId}
          and ${agentActivity.vmId} = ${ctx.vmId}
          and ${agentActivity.dedupeKey} = v.dedupe_key
          and not (${agentActivity.detail} ? 'title')
          and coalesce(${agentActivity.detail}->>'trigger', '') not in ('heartbeat', 'cron')`);
    }
  }

  const sinkCtx = { organizationId: ctx.organizationId, vmId: ctx.vmId, role: ctx.role, now };
  for (const { sink, records: rows } of split.batches) accepted += await sink.write(rows, sinkCtx);

  return Response.json({ accepted, duplicates: total - accepted, ...(skipped ? { skipped, issue: firstIssue } : {}) });
}

/**
 * App call rows: the gate's record of a call and the runtime's record of its run share a key, and
 * either may come first, more than once. The details are merged (the newer record's fields win),
 * the row keeps the earlier time (the run's start), and its status is worked out again from the
 * merged detail, so a result the gate stopped stays blocked although the run itself worked. Only
 * rows from the same firewall merge.
 */
async function writeConnectorRows(rows: Row[]): Promise<number> {
  const org = rows[0]!.organizationId;
  const proxy = String(rows[0]!.detail?.proxyVmId ?? "");
  // A waiting row whose run is already here (shipped before it, or in this batch) is not written:
  // which arrives first must not decide whether the call shows once or twice.
  const waiting = rows.flatMap((r) => (r.dedupeKey.startsWith("connector-call:") ? [r.dedupeKey.slice("connector-call:".length)] : []));
  const followed = new Set(rows.flatMap((r) => (typeof r.detail?.follows === "string" ? [r.detail.follows] : [])));
  if (waiting.length) {
    const found = await db
      .select({ follows: sql<string>`${agentActivity.detail}->>'follows'` })
      .from(agentActivity)
      .where(and(eq(agentActivity.organizationId, org), inArray(sql`${agentActivity.detail}->>'follows'`, waiting), sql`${agentActivity.detail}->>'proxyVmId' = ${proxy}`));
    for (const f of found) followed.add(f.follows);
  }
  rows = rows.filter((r) => !(r.dedupeKey.startsWith("connector-call:") && followed.has(r.dedupeKey.slice("connector-call:".length))));
  if (!rows.length) return 0;
  const byKey = new Map<string, Row>();
  for (const row of rows) {
    const prev = byKey.get(row.dedupeKey);
    if (!prev) byKey.set(row.dedupeKey, row);
    else {
      const detail = { ...prev.detail, ...row.detail };
      byKey.set(row.dedupeKey, { ...prev, vmId: prev.vmId ?? row.vmId, occurredAt: prev.occurredAt < row.occurredAt ? prev.occurredAt : row.occurredAt, summary: row.detail?.decision ? row.summary : prev.summary, detail, status: connectorStatus(detail) });
    }
  }
  // The Integrations rules' counts take a call once, when its decision first arrives: a line the
  // firewall sends again, or the same ask repeated before anyone answered, is already in its row.
  // One organization's call rows are written one batch at a time (a transaction-scoped lock), so a
  // batch the firewall sends again while the first is still in flight cannot count a call twice.
  const deciding = [...byKey.values()].filter((r) => typeof r.detail?.decision === "string");
  const merged = sql`${agentActivity.detail} || excluded.detail`;
  const written = await db.transaction(async (tx) => {
    if (deciding.length) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`connector-calls:${org}`}))`);
    const decided = new Set(
      deciding.length
        ? (
            await tx
              .select({ key: agentActivity.dedupeKey })
              .from(agentActivity)
              .where(and(eq(agentActivity.organizationId, org), inArray(agentActivity.dedupeKey, deciding.map((r) => r.dedupeKey)), sql`${agentActivity.detail} ? 'decision'`))
          ).map((r) => r.key)
        : [],
    );
    // A run that follows an ask stands in for it. When the ask's own line is not stored (it came in
    // this batch, or has not arrived yet), the ask was never counted: the run counts it.
    const waitingKeys = deciding.flatMap((r) => (typeof r.detail?.follows === "string" ? [`connector-call:${r.detail.follows}`] : []));
    const waitingStored = new Set(
      waitingKeys.length
        ? (
            await tx
              .select({ key: agentActivity.dedupeKey })
              .from(agentActivity)
              .where(and(eq(agentActivity.organizationId, org), inArray(agentActivity.dedupeKey, waitingKeys), sql`${agentActivity.detail} ? 'decision'`))
          ).map((r) => r.key)
        : [],
    );
    const rows = await tx
      .insert(agentActivity)
      .values([...byKey.values()])
      .onConflictDoUpdate({
        target: [agentActivity.organizationId, agentActivity.dedupeKey],
        set: {
          detail: merged,
          occurredAt: sql`least(${agentActivity.occurredAt}, excluded.occurred_at)`,
          vmId: sql`coalesce(${agentActivity.vmId}, excluded.vm_id)`,
          // The gate's line names the action or the method and path; the run's only the action.
          summary: sql`case when excluded.detail ? 'decision' then excluded.summary else ${agentActivity.summary} end`,
          status: sql`case when (${merged})->>'decision' = 'blocked' then 'blocked' when (${merged})->>'decision' in ('asked', 'held') then 'asked' when (${merged})->>'ok' = 'true' then 'succeeded' when (${merged})->>'ok' = 'false' then 'failed' else 'unknown' end`,
        },
        setWhere: sql`${agentActivity.detail}->>'proxyVmId' is not distinct from excluded.detail->>'proxyVmId'`,
      })
      .returning({ id: agentActivity.id, key: agentActivity.dedupeKey });
    const wrote = new Set(rows.map((w) => w.key));
    const hits = deciding.flatMap((r) => {
      if (decided.has(r.dedupeKey) || !wrote.has(r.dedupeKey)) return [];
      const d = r.detail ?? {};
      const line = { ts: 0, vm_id: r.vmId ?? "", decision: String(d.decision), by: String(d.by), rule: typeof d.rule === "string" ? d.rule : null, rule_id: typeof d.ruleId === "string" ? d.ruleId : null, released: d.released === true };
      if (typeof d.follows === "string") {
        // An approved ask whose line was never counted: count the ask, not the run (one call).
        if (waitingStored.has(`connector-call:${d.follows}`) || d.after !== "asked") return [];
        const hit = hitFromCall({ ...line, decision: "asked" }, r.occurredAt);
        return hit ? [hit] : [];
      }
      const hit = hitFromCall(line, r.occurredAt);
      return hit ? [hit] : [];
    });
    if (hits.length) await bumpRuleHourly(tx, org, hits);
    return rows;
  });
  // A call that asked (or was held) and then ran is one call: its waiting row gives way to the run's.
  const replaced = [...byKey.values()].flatMap((r) => (typeof r.detail?.follows === "string" ? [`connector-call:${r.detail.follows}`] : []));
  if (replaced.length) {
    await db.delete(agentActivity).where(and(eq(agentActivity.organizationId, org), inArray(agentActivity.dedupeKey, replaced), sql`${agentActivity.detail}->>'proxyVmId' = ${proxy}`));
  }
  return written.length;
}
