import type { ProblemSeverity, ProblemState } from "@/lib/db/schema/problems";

/**
 * The coded checks behind the problems list (docs/features/problems.md): which kinds there are,
 * when each opens and closes, and how each reads. Pure, so every threshold has a unit test.
 */

export const PROBLEM_KINDS = [
  "model_key_refused",
  "model_no_credit",
  "model_rate_limited",
  "included_used_up",
  "included_paused",
  "model_signin_failed",
  "google_signin_failed",
  "mcp_signin_needed",
  "app_failing",
  "channel_disconnected",
  "mailbox_disconnected",
  "firewall_down",
  "agent_unreachable",
  // The firewall reaches the agent, but the agent's own reports stopped: it cannot get out
  // (T-famfix: Family's agent had no egress for a day after a firewall update).
  "agent_offline",
  "openclaw_down",
  "stopped_unexpectedly",
  "disk_full",
  "job_failing",
  // A self-hosted console on PGlite: its own database backup (apps/saas/docs/pglite-backups.md).
  "db_backup_failed",
  // A self-hosted console's agent in Docker whose way out is not locked to the firewall, because its
  // host does not answer (apps/saas/docs/features/docker-agents.md).
  "docker_egress_unlocked",
  // A self-hosted console's Docker host where another program holds the port the agents' pages need
  // (the front proxy's, `front-proxy.server.ts`): Chat, Screen and Files cannot open there.
  "docker_pages_port_taken",
] as const;
export type ProblemKind = (typeof PROBLEM_KINDS)[number];

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Kinds counted from the agent's traffic: so many failures in a window open one. */
export const COUNTED: Partial<Record<ProblemKind, { threshold: number; windowMs: number; severity: ProblemSeverity; resetsOnOk: boolean; quietMs: number }>> = {
  // A refused key: three in ten minutes with nothing getting through after them.
  model_key_refused: { threshold: 3, windowMs: 10 * MIN, severity: "err", resetsOnOk: true, quietMs: 24 * HOUR },
  model_no_credit: { threshold: 2, windowMs: 10 * MIN, severity: "err", resetsOnOk: true, quietMs: 24 * HOUR },
  // Some calls get through while a provider rate-limits, so a success does not close it; quiet does.
  model_rate_limited: { threshold: 20, windowMs: 10 * MIN, severity: "warn", resetsOnOk: false, quietMs: 30 * MIN },
};

/**
 * Hosts where the organization's credential is a sign-in (ChatGPT). OpenClaw does not retry a call
 * a sign-in was refused on, and goes on only with the account's GET endpoints, so a refused sign-in
 * may show once and never three times (T-famfix). One refusal opens it there.
 */
export const SIGN_IN_HOSTS: readonly string[] = ["chatgpt.com"];

/** The counted rule for a kind on a host: a refused sign-in opens at once. */
export function countedRule(kind: ProblemKind, host: string): NonNullable<(typeof COUNTED)[ProblemKind]> | undefined {
  const rule = COUNTED[kind];
  if (rule && kind === "model_key_refused" && SIGN_IN_HOSTS.includes(host)) return { ...rule, threshold: 1 };
  return rule;
}

/** The proxy's `model_error` code, as the kind it counts towards. */
export const MODEL_ERROR_KIND: Record<string, ProblemKind> = {
  auth: "model_key_refused",
  credit: "model_no_credit",
  rate_limit: "model_rate_limited",
};

/** How long an agent's own minute samples may be missing before its way out counts as down. */
export const OFFLINE_AFTER_MS = 5 * MIN;

/**
 * An agent with no way out: its firewall reaches it now (so it is up), it sent samples before, and
 * the console last received one more than `OFFLINE_AFTER_MS` ago (`vm.samples_seen_at`, our clock,
 * never the box's). Its samples go out the way everything it sends does, so they are what stops. It
 * stays open as long as none arrive, however long that is. Not right after the agent's row changed
 * (a start, a rebuild).
 */
export function agentOffline(a: { reached: boolean | null; lastSampleAt: Date | null; changedAt: Date | null }, now: Date): boolean {
  if (a.reached !== true || !a.lastSampleAt) return false;
  const quiet = now.getTime() - a.lastSampleAt.getTime();
  if (a.changedAt && now.getTime() - a.changedAt.getTime() < OFFLINE_AFTER_MS) return false;
  return quiet > OFFLINE_AFTER_MS;
}

/** Kinds that hold while a condition holds: how long it must hold before anyone sees it. */
export const HELD: Partial<Record<ProblemKind, number>> = {
  firewall_down: 5 * MIN,
  agent_unreachable: 5 * MIN,
  // Longer than the others: a firewall Update takes every agent's way out for its whole length.
  agent_offline: 10 * MIN,
  channel_disconnected: 10 * MIN,
  openclaw_down: 5 * MIN,
  disk_full: 3 * MIN,
};

/** Kinds the agent's minute sample keeps alive: without a fresh sample they close by themselves. */
export const SAMPLED: readonly ProblemKind[] = ["channel_disconnected", "openclaw_down", "disk_full"];
/** A sampled problem with no sample for this long is closed: the agent is off or unreachable, which has its own line. */
export const SAMPLE_STALE_MS = 15 * MIN;

/** A watching row whose failures stopped this long ago is dropped. */
export const WATCH_STALE_MS = 30 * MIN;

/** The daily email (docs/features/problems.md#the-daily-email). */
export const EMAIL_EVERY_MS = 24 * HOUR;
/** A problem must have been open this long before an email names it, so a blip is never mailed. */
export const EMAIL_HOLD_MS = 30 * MIN;
/** Kinds people are not emailed about: ours to fix, and ops already knows. */
export const NOT_EMAILED: readonly ProblemKind[] = [
  "included_paused",
  // Its own email already goes out at 80% and 100% of the month (lib/emails/ai-usage.tsx).
  "included_used_up",
];
/** A counted problem (refusals on the traffic) is emailed only while it is still happening. */
export const EMAIL_RECENT_MS = 10 * MIN;
/** A rate limit is emailed only once it has gone on this long: a burst is not worth an email. */
export const EMAIL_RATE_LIMIT_LASTED_MS = 30 * MIN;
/** A problem with the same key emailed this recently is not new: a flapping problem is not mailed every day. */
export const EMAIL_REPEAT_MS = 7 * 24 * HOUR;

export const DISK_WARN_PCT = 85;
/** An open disk problem stays open down to here, so a disk at 84-86% does not open and close all day. */
export const DISK_CLEAR_PCT = 80;
export const DISK_ERR_PCT = 95;

/**
 * OpenClaw states that are a problem. `stopped` only when nobody stopped it on purpose (no reason
 * from the console, no emergency stop, no OpenClaw doctor run): `openclawDownReason`.
 */
export const OPENCLAW_DOWN_STATES: readonly string[] = ["crashing", "failed"];
/** A problem this soon after an Update says so: the Update is the likely cause, and Doctor the fix. */
export const AFTER_UPDATE_MS = 6 * HOUR;

/**
 * Whether the agent's OpenClaw state is a problem, and the reason word for its text: the state
 * (`crashing`, `failed`, `stopped`), or `after_update` when an Update ended within `AFTER_UPDATE_MS`.
 * Null when it is not one.
 */
export function openclawDownReason(state: string, facts: { stoppedOnPurpose: boolean; lastUpdateAt: Date | null; now: Date }): string | null {
  const down = OPENCLAW_DOWN_STATES.includes(state) || (state === "stopped" && !facts.stoppedOnPurpose);
  if (!down) return null;
  if (facts.lastUpdateAt && facts.now.getTime() - facts.lastUpdateAt.getTime() < AFTER_UPDATE_MS) return "after_update";
  return state;
}

/** Sign-in codes on an MCP server's calls: the firewall already tried a refresh before saying them. */
export const MCP_SIGNIN_CODES: readonly string[] = ["credential_refused", "reauth_required"];
/** An app's run failing for this reason, this many times in a row, is `app_failing`. */
export const APP_AUTH_RE =
  /(?:^|[_.:-])(?:unauthori[sz]ed|unauthenticated|forbidden|auth(?:entication)?_(?:failed|error|required|expired|invalid)|invalid_(?:token|credentials?|grant|api_key)|(?:access_)?token_(?:expired|revoked|invalid)|expired_token|credential_refused|reauth_required|not_connected|connection_expired|401|403)$/i;
export const APP_FAILS_IN_A_ROW = 3;
export const JOB_FAILS_IN_A_ROW = 3;
/** How far back the sweep looks at app and job runs. */
export const RUN_LOOKBACK_MS = 24 * HOUR;

/**
 * The job a scheduled run belongs to, from its session key: OpenClaw may give each run of a cron job
 * its own session (`...:cron:<job>:run:<id>`), and the runs of one job must count together.
 */
export function cronJobOf(sessionKey: string): string {
  return sessionKey.replace(/:run:[^:]*$/, "");
}

export function problemKey(vmId: string | null, kind: ProblemKind, target = ""): string {
  return `${vmId ?? "-"}:${kind}:${target}`;
}

/** Hosts the proxy marks as model providers, with the names people know them by. */
const PROVIDER_NAMES: Record<string, string> = {
  "ai-gateway.vercel.sh": "Vercel AI Gateway",
  "api.openai.com": "OpenAI",
  "chatgpt.com": "ChatGPT",
  "api.anthropic.com": "Anthropic",
  "generativelanguage.googleapis.com": "Google Gemini",
  "aiplatform.googleapis.com": "Google Vertex AI",
  "openrouter.ai": "OpenRouter",
  "api.x.ai": "xAI",
  "api.mistral.ai": "Mistral",
  "api.groq.com": "Groq",
  "api.deepseek.com": "DeepSeek",
  "api.moonshot.ai": "Moonshot",
  "api.together.xyz": "Together AI",
  "api.fireworks.ai": "Fireworks",
  "api.cerebras.ai": "Cerebras",
  "api.perplexity.ai": "Perplexity",
};

export function providerName(host: string): string {
  return PROVIDER_NAMES[host.toLowerCase()] ?? host;
}

/** An egress row as the ingest inserted it: only the fields the checks read. */
export type EgressFact = { vmId: string | null; occurredAt: Date; detail: Record<string, unknown> };

export type ModelFailures = { vmId: string; host: string; kind: ProblemKind; n: number; lastAt: Date };

/**
 * One batch of egress rows: the model refusals per agent, host and kind, and the newest call per
 * agent and host that got an answer below 400. Rows without an agent are the firewall's own.
 */
export function classifyEgress(rows: readonly EgressFact[]): { failures: ModelFailures[]; oks: Map<string, Date> } {
  const failures = new Map<string, ModelFailures>();
  const oks = new Map<string, Date>();
  for (const r of rows) {
    if (!r.vmId) continue;
    const host = typeof r.detail.host === "string" ? r.detail.host.toLowerCase() : "";
    if (!host) continue;
    const code = typeof r.detail.modelError === "string" ? r.detail.modelError : null;
    const kind = code ? MODEL_ERROR_KIND[code] : undefined;
    const method = typeof r.detail.method === "string" ? r.detail.method.toUpperCase() : "";
    // A refusal counts on any call the proxy marked: it marks a model call (a POST), and a 401 on
    // any other call with the credential, which a refused sign-in gets on every endpoint (it leaves
    // out a restricted key's 401 for missing scopes).
    if (kind) {
      const k = problemKey(r.vmId, kind, host);
      const f = failures.get(k) ?? { vmId: r.vmId, host, kind, n: 0, lastAt: r.occurredAt };
      f.n++;
      if (r.occurredAt > f.lastAt) f.lastAt = r.occurredAt;
      failures.set(k, f);
      continue;
    }
    // Only a model call that got through says the agent can answer: a POST. Listing the models with
    // a restricted key, or a page on the same host, does not.
    if (method !== "POST") continue;
    const status = typeof r.detail.statusCode === "number" ? r.detail.statusCode : null;
    if (status !== null && status >= 200 && status < 400) {
      const k = `${r.vmId}|${host}`;
      const prev = oks.get(k);
      if (!prev || r.occurredAt > prev) oks.set(k, r.occurredAt);
    }
  }
  return { failures: [...failures.values()], oks };
}

/**
 * A counted row after `n` more failures at `at`: the window restarts when the last one began more
 * than `windowMs` before, and the row opens once the window holds `threshold`.
 */
export function countFailures(
  row: { count: number; windowStart: Date | null; state: ProblemState } | null,
  n: number,
  at: Date,
  rule: { threshold: number; windowMs: number },
): { count: number; windowStart: Date; state: "watching" | "open" } {
  const inWindow = row?.windowStart && at.getTime() - row.windowStart.getTime() <= rule.windowMs;
  const count = inWindow ? row!.count + n : n;
  const windowStart = inWindow ? row!.windowStart! : at;
  const state = row?.state === "open" || count >= rule.threshold ? "open" : "watching";
  return { count, windowStart, state };
}

/**
 * Disk use as a severity, or null when there is no problem. A disk problem opens at 85% and, once
 * there is one (`open`), closes only under 80%.
 */
export function diskSeverity(pct: number | null | undefined, open = false): ProblemSeverity | null {
  if (typeof pct !== "number" || !Number.isFinite(pct)) return null;
  if (pct >= DISK_ERR_PCT) return "err";
  if (pct >= DISK_WARN_PCT) return "warn";
  if (open && pct >= DISK_CLEAR_PCT) return "warn";
  return null;
}

export type ChannelSampleFact = { type: string; configured: boolean; running: boolean; connected: boolean; reason: string | null; seen?: boolean };

/**
 * Whether a channel the console set up on this agent is down, by the box's sample.
 *
 * - Telegram running with no error, or only a network one, is up. OpenClaw (2026.10) marks it
 *   connected and clears the error on its next good poll; an older OpenClaw never says connected,
 *   and a network error while it keeps polling is a blip, not a revoked token.
 * - WhatsApp that has never connected on this agent (`seen`) is waiting for its QR scan. An agent
 *   from before `seen` sends none, and its WhatsApp is not judged.
 */
export function channelDown(c: ChannelSampleFact): boolean {
  if (!c.configured) return false;
  if (c.connected) return false;
  if (c.type === "telegram" && c.running && (!c.reason || c.reason === "network")) return false;
  if (c.type === "whatsapp" && c.seen !== true) return false;
  return true;
}

/** Runs newest first: true when the newest `n` all failed. */
export function failedInARow<T>(runs: readonly T[], n: number, failed: (r: T) => boolean): boolean {
  return runs.length >= n && runs.slice(0, n).every(failed);
}

const CHANNEL_NAMES: Record<string, string> = { telegram: "Telegram", slack: "Slack", whatsapp: "WhatsApp" };

export type ProblemFacts = {
  kind: string;
  vmId: string | null;
  target: string;
  reason: string | null;
  severity: ProblemSeverity;
  detail: Record<string, string | number | null>;
};

export type ProblemFix = { label: string; href: string };

/**
 * A model credential in the words people use: "ChatGPT sign-in", "Claude sign-in", "OpenAI key".
 * Null when the provider is not known (a row from before the sweep stored it).
 */
export function credentialWords(provider: unknown, credKind: unknown): string | null {
  if (typeof provider !== "string" || !provider) return null;
  const key = credKind === "api_key";
  switch (provider) {
    case "openai":
    case "openai_codex":
      return key ? "OpenAI key" : "ChatGPT sign-in";
    case "anthropic":
      return key ? "Anthropic key" : "Claude sign-in";
    case "google":
      return "Google Gemini key";
    case "openrouter":
      return "OpenRouter key";
    case "vercel_gateway":
      return "Vercel AI Gateway key";
    default:
      return key ? `${provider} key` : `${provider} sign-in`;
  }
}

/** Kinds about one thing the organization set up once and shares with some of its agents. */
const SHARED_KINDS: readonly string[] = ["model_signin_failed", "google_signin_failed", "mcp_signin_needed", "app_failing"];
/** Kinds about every agent at once. */
const EVERY_AGENT_KINDS: readonly string[] = ["firewall_down", "included_used_up", "included_paused"];
/** Kinds about the console itself, not the agents. */
const CONSOLE_KINDS: readonly string[] = ["db_backup_failed"];

/** "a", "a and b", "a, b and c", "a, b, c and 2 more". */
export function nameList(names: readonly string[], max = 3): string {
  const shown = names.slice(0, max);
  const more = names.length - shown.length;
  if (more > 0) return `${shown.join(", ")} and ${more} more`;
  if (shown.length <= 1) return shown[0] ?? "";
  return `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}

/**
 * What a problem without an agent of its own affects, in a sentence for the email: the agents a
 * shared sign-in or app is given to, or every agent for the firewall. Null for a problem that is
 * about one agent (its name is shown with it instead).
 */
export function problemScope(kind: string, vmId: string | null, agents: readonly string[]): string | null {
  if (vmId) return null;
  if (EVERY_AGENT_KINDS.includes(kind)) return kind === "firewall_down" ? "Affects every agent." : "Affects every agent on the included AI.";
  if (CONSOLE_KINDS.includes(kind)) return "The console’s own database.";
  if (kind === "docker_pages_port_taken") return "Affects every agent on that Docker server.";
  if (SHARED_KINDS.includes(kind)) return agents.length ? `Used by ${nameList(agents)}.` : "No agent uses it.";
  return null;
}

/** "the ..." in the middle of a subject line; other first words (OpenAI, Telegram) keep their case. */
const midSentence = (text: string) => text.replace(/^The /, "the ").replace(/\.$/, "");

/**
 * The problems email's subject: the organization first, so someone in two organizations can tell
 * them apart. One problem reads as itself, after its agent's name; several are counted.
 */
export function problemsEmailSubject(organizationName: string, fresh: readonly { agent: string | null; text: string }[]): string {
  const subject =
    fresh.length === 1
      ? `${organizationName}${fresh[0]!.agent ? `, ${fresh[0]!.agent}` : ""}: ${midSentence(fresh[0]!.text)}`
      : `${organizationName}: ${fresh.length} things need your attention`;
  return subject.length > 120 ? `${subject.slice(0, 119)}…` : subject;
}

/** One problem as people read it: a sentence about the agent (or the firewall) and where to fix it. */
export function problemText(p: ProblemFacts): { text: string; fix: ProblemFix | null } {
  const agent = (path = "") => (p.vmId ? `/dashboard/agents/${p.vmId}${path}` : "/dashboard");
  const name = typeof p.detail.name === "string" && p.detail.name ? p.detail.name : null;
  const provider = providerName(p.target);
  switch (p.kind as ProblemKind) {
    case "model_key_refused":
      return { text: `${provider} refused the agent's key.`, fix: { label: "Open Model", href: agent("#model") } };
    case "model_no_credit":
      return { text: `${provider} says the account has no credit left.`, fix: { label: "Open Model", href: agent("#model") } };
    case "model_rate_limited":
      return { text: `${provider} keeps refusing calls for going over its rate limit.`, fix: { label: "Open Model", href: agent("#model") } };
    case "included_used_up":
      return { text: "The included AI for this month is used up. Agents on it have stopped answering.", fix: { label: "Model providers", href: "/settings/ai-models" } };
    case "included_paused":
      return { text: "Included AI is paused on our side. We have been told and are on it.", fix: null };
    case "model_signin_failed": {
      const what = credentialWords(p.detail.provider, p.detail.credKind);
      if (!what) return { text: `The ${name ?? "model"} sign-in stopped working.`, fix: { label: "Sign in again", href: "/settings/ai-models" } };
      return { text: `The ${what}${name ? ` ${name}` : ""} stopped working.`, fix: { label: what.endsWith("key") ? "Open Model providers" : "Sign in again", href: "/settings/ai-models" } };
    }
    case "google_signin_failed":
      return { text: `The Google account${name ? ` ${name}` : ""} was signed out.`, fix: { label: "Reconnect", href: "/dashboard/integrations/google" } };
    case "mcp_signin_needed":
      return { text: `The MCP server ${name ?? p.target} needs a new sign-in.`, fix: { label: "Sign in again", href: "/dashboard/integrations#mcp" } };
    case "app_failing":
      return { text: `${name ?? p.target} refused the agent's last ${APP_FAILS_IN_A_ROW} calls.`, fix: { label: "Open Integrations", href: "/dashboard/integrations" } };
    case "channel_disconnected": {
      const ch = CHANNEL_NAMES[name ?? ""] ?? "A channel";
      const why = p.reason === "auth" ? ": its token was refused" : p.reason === "logged_out" ? ": it was logged out" : "";
      return { text: `${ch} is not connected${why}.`, fix: { label: "Open Channels", href: agent("#channels") } };
    }
    case "mailbox_disconnected":
      return { text: `The agent's mailbox${name ? ` ${name}` : ""} has stopped working.`, fix: { label: "Open Email", href: "/dashboard/integrations/agentmail" } };
    case "firewall_down":
      return { text: "The firewall stopped checking in, so your agents can’t reach the internet.", fix: { label: "Open Firewall", href: "/dashboard/firewall" } };
    case "agent_offline":
      return { text: "This agent can’t reach the internet. The firewall can reach it, but nothing the agent sends gets out.", fix: { label: "Open Doctor", href: agent("#doctor") } };
    case "agent_unreachable":
      return { text: "The firewall can’t reach this agent.", fix: { label: "Open Doctor", href: agent("#doctor") } };
    case "openclaw_down": {
      const text =
        p.reason === "after_update"
          ? "OpenClaw hasn’t run properly since the last update."
          : p.reason === "stopped"
            ? "OpenClaw stopped, and nobody stopped it from ControlClaw."
            : p.reason === "failed"
              ? "OpenClaw stopped and didn’t start again."
              : "OpenClaw keeps crashing.";
      return { text, fix: { label: "Open Doctor", href: agent("#doctor") } };
    }
    case "stopped_unexpectedly": {
      const how = p.reason === "provider" ? "was powered off at Hetzner" : "shut down by itself";
      if (p.target === "firewall") return { text: `The firewall’s server ${how}, so your agents can’t reach the internet.`, fix: { label: "Open Firewall", href: "/dashboard/firewall" } };
      return { text: `The agent’s server ${how}. Nobody stopped it from ControlClaw.`, fix: { label: "Open Doctor", href: agent("#doctor") } };
    }
    case "disk_full": {
      const pct = typeof p.detail.pct === "number" ? `${Math.round(p.detail.pct)}%` : "nearly";
      return { text: `The disk is ${pct} full.`, fix: { label: "Open Doctor", href: agent("#doctor") } };
    }
    case "job_failing":
      return { text: `A scheduled job failed ${JOB_FAILS_IN_A_ROW} times in a row.`, fix: { label: "Open logs", href: agent("/logs") } };
    case "docker_egress_unlocked":
      // The host answers, but Docker would not stop the container (a label that is not this
      // console's, a stop that ran out of time): the agent's own page, not the host's.
      if (p.reason === "stop_failed") {
        return {
          text: "Its way out is not locked to the firewall yet, and Docker on its host would not stop it. It may reach the internet directly. Stop its container on the host, or delete the agent.",
          fix: { label: "Open agent", href: agent() },
        };
      }
      return {
        text: "Its way out is not locked to the firewall yet: its Docker host does not answer. It may reach the internet directly until the host answers again.",
        fix: { label: "Open Private cloud", href: "/settings/private-cloud" },
      };
    case "docker_pages_port_taken":
      // The sentence is the console's own (`pagesPortTakenMessage`), kept on the host's check.
      return {
        text: typeof p.detail.problem === "string" && p.detail.problem ? p.detail.problem : "Another program holds the port your agents’ pages need, so they can’t open.",
        fix: { label: "Open Private cloud", href: "/settings/private-cloud" },
      };
    case "db_backup_failed": {
      // `why` is a plain reason from `failureReason`, never the error with its paths.
      const why = typeof p.detail.why === "string" && p.detail.why ? `: ${p.detail.why}` : "";
      const fix = { label: "Open Settings", href: "/settings/organization#database-backup" };
      if (p.reason === "old") return { text: `The console’s database has not been backed up for over two days${why}.`, fix };
      if (p.reason === "settings") return { text: `The console’s database is not backed up${why}.`, fix };
      if (p.reason === "unfinished") return { text: "The last backup of the console’s database did not finish: the console stopped during it.", fix };
      return { text: `The last backup of the console’s database failed${why}.`, fix };
    }
    default:
      return { text: "Something is wrong.", fix: null };
  }
}

const SEVERITY_RANK: Record<ProblemSeverity, number> = { warn: 1, err: 2 };

/** Worst first, then the newest. */
export function byWorst<T extends { severity: ProblemSeverity; openedAt: Date | null; firstSeenAt: Date }>(a: T, b: T): number {
  return SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || (b.openedAt ?? b.firstSeenAt).getTime() - (a.openedAt ?? a.firstSeenAt).getTime();
}

export type EmailCandidate = {
  id: string;
  key: string;
  kind: string;
  severity: ProblemSeverity;
  firstSeenAt: Date;
  lastSeenAt: Date;
  openedAt: Date | null;
  emailedAt: Date | null;
  emailedSeverity: ProblemSeverity | null;
};

/** Whether this problem may be in an email now, whatever was sent before. */
export function emailable(p: EmailCandidate, now: Date): boolean {
  if (!p.openedAt || now.getTime() - p.openedAt.getTime() < EMAIL_HOLD_MS) return false;
  if (NOT_EMAILED.includes(p.kind as ProblemKind)) return false;
  if (COUNTED[p.kind as ProblemKind]) {
    // Refusals that stopped are not mailed: the agent may already be fine.
    if (now.getTime() - p.lastSeenAt.getTime() > EMAIL_RECENT_MS) return false;
    if (p.kind === "model_rate_limited" && p.lastSeenAt.getTime() - p.firstSeenAt.getTime() < EMAIL_RATE_LIMIT_LASTED_MS) return false;
  }
  return true;
}

/**
 * What the daily email would hold, or null when none is due: an email goes when the last one is
 * a day old and at least one problem that may be emailed (`emailable`) is new or worse since it was
 * last emailed. It lists those first, then the rest still open (named before, still there).
 *
 * `recent` is what earlier emails said about each key in the last `EMAIL_REPEAT_MS`, including rows
 * that have closed since: a problem that closed and came back is a new row, but not news.
 */
export function emailSelection<T extends EmailCandidate>(
  open: readonly T[],
  lastEmailAt: Date | null,
  now: Date,
  recent: ReadonlyMap<string, ProblemSeverity> = new Map(),
): { fresh: T[]; still: T[] } | null {
  if (lastEmailAt && now.getTime() - lastEmailAt.getTime() < EMAIL_EVERY_MS) return null;
  const ripe = open.filter((p) => emailable(p, now));
  const isFresh = (p: T) => {
    const before = p.emailedAt ? p.emailedSeverity : (recent.get(p.key) ?? null);
    if (!p.emailedAt && !recent.has(p.key)) return true;
    return before !== null && SEVERITY_RANK[p.severity] > SEVERITY_RANK[before];
  };
  const fresh = ripe.filter(isFresh);
  if (fresh.length === 0) return null;
  const order = (a: T, b: T) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
  return { fresh: [...fresh].sort(order), still: ripe.filter((p) => !isFresh(p)).sort(order) };
}
