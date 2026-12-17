import assert from "node:assert/strict";
import { test } from "node:test";
import {
  APP_AUTH_RE,
  EMAIL_RATE_LIMIT_LASTED_MS,
  EMAIL_RECENT_MS,
  cronJobOf,
  EMAIL_EVERY_MS,
  EMAIL_HOLD_MS,
  PROBLEM_KINDS,
  AFTER_UPDATE_MS,
  openclawDownReason,
  channelDown,
  classifyEgress,
  countedRule,
  agentOffline,
  countFailures,
  diskSeverity,
  emailSelection,
  failedInARow,
  problemKey,
  problemText,
  credentialWords,
  nameList,
  problemScope,
  problemsEmailSubject,
  type EmailCandidate,
} from "./problem-rules";

const at = new Date("2026-10-26T12:00:00Z");
const plus = (ms: number) => new Date(at.getTime() + ms);
const MIN = 60_000;

test("three refusals in ten minutes open a refused key; two do not", () => {
  const rule = { threshold: 3, windowMs: 10 * MIN };
  const one = countFailures(null, 2, at, rule);
  assert.deepEqual(one, { count: 2, windowStart: at, state: "watching" });
  const two = countFailures({ ...one, state: one.state }, 1, plus(9 * MIN), rule);
  assert.equal(two.count, 3);
  assert.equal(two.state, "open");
});

test("refusals spread over more than the window start it again", () => {
  const rule = { threshold: 3, windowMs: 10 * MIN };
  const first = countFailures(null, 2, at, rule);
  const late = countFailures({ ...first }, 1, plus(11 * MIN), rule);
  assert.deepEqual(late, { count: 1, windowStart: plus(11 * MIN), state: "watching" });
});

test("an open problem stays open as its window restarts", () => {
  const rule = { threshold: 3, windowMs: 10 * MIN };
  const next = countFailures({ count: 5, windowStart: at, state: "open" }, 1, plus(60 * MIN), rule);
  assert.equal(next.state, "open");
  assert.equal(next.count, 1);
});

test("a batch splits into refusals per agent, host and kind, and the newest success per agent and host", () => {
  const rows = [
    { vmId: "a", occurredAt: at, detail: { host: "api.openai.com", method: "POST", statusCode: 401, modelError: "auth" } },
    { vmId: "a", occurredAt: plus(MIN), detail: { host: "API.OPENAI.COM", method: "post", statusCode: 401, modelError: "auth" } },
    { vmId: "a", occurredAt: plus(2 * MIN), detail: { host: "api.openai.com", method: "POST", statusCode: 429, modelError: "credit" } },
    // A refused credential on any other call counts too: the proxy marks only a 401 there, and not
    // a restricted key's (T-famfix: a dead ChatGPT sign-in only got GETs after its first refusal).
    { vmId: "a", occurredAt: at, detail: { host: "api.openai.com", method: "GET", statusCode: 401, modelError: "auth" } },
    // A GET that got through says nothing about model calls.
    { vmId: "a", occurredAt: plus(4 * MIN), detail: { host: "api.openai.com", method: "GET", statusCode: 200 } },
    { vmId: "b", occurredAt: plus(MIN), detail: { host: "api.anthropic.com", statusCode: 200, method: "POST" } },
    { vmId: "b", occurredAt: plus(3 * MIN), detail: { host: "api.anthropic.com", statusCode: 200, method: "POST" } },
    // A page on the same host is not a model call.
    { vmId: "b", occurredAt: plus(5 * MIN), detail: { host: "api.anthropic.com", statusCode: 200, method: "GET" } },
    // The firewall's own traffic, a refusal without a code, a server error: none of them count.
    { vmId: null, occurredAt: at, detail: { host: "api.openai.com", method: "POST", modelError: "auth" } },
    { vmId: "a", occurredAt: at, detail: { host: "api.openai.com", statusCode: 401 } },
    { vmId: "a", occurredAt: at, detail: { host: "api.openai.com", statusCode: 503 } },
  ];
  const { failures, oks } = classifyEgress(rows);
  const auth = failures.find((f) => f.kind === "model_key_refused")!;
  assert.deepEqual({ ...auth }, { vmId: "a", host: "api.openai.com", kind: "model_key_refused", n: 3, lastAt: plus(MIN) });
  assert.equal(failures.find((f) => f.kind === "model_no_credit")!.n, 1);
  assert.equal(failures.length, 2);
  assert.deepEqual([...oks], [["b|api.anthropic.com", plus(3 * MIN)]]);
});

test("a refused sign-in opens on one refusal, a refused key on three", () => {
  assert.equal(countedRule("model_key_refused", "chatgpt.com")!.threshold, 1);
  assert.equal(countedRule("model_key_refused", "api.openai.com")!.threshold, 3);
  assert.equal(countedRule("model_no_credit", "chatgpt.com")!.threshold, 2);
  assert.equal(countFailures(null, 1, at, countedRule("model_key_refused", "chatgpt.com")!).state, "open");
});

test("an agent the firewall reaches whose own samples stopped has no way out", () => {
  const quiet = (min: number) => new Date(at.getTime() - min * MIN);
  const now = at;
  assert.equal(agentOffline({ reached: true, lastSampleAt: quiet(6), changedAt: quiet(60) }, now), true);
  assert.equal(agentOffline({ reached: true, lastSampleAt: quiet(2), changedAt: quiet(60) }, now), false, "a sample a minute or two old is normal");
  assert.equal(agentOffline({ reached: false, lastSampleAt: quiet(30), changedAt: quiet(60) }, now), false, "unreachable is its own problem");
  assert.equal(agentOffline({ reached: null, lastSampleAt: quiet(30), changedAt: quiet(60) }, now), false, "nothing known");
  assert.equal(agentOffline({ reached: true, lastSampleAt: null, changedAt: quiet(60) }, now), false, "an agent that never sent samples");
  assert.equal(agentOffline({ reached: true, lastSampleAt: quiet(30), changedAt: quiet(1) }, now), false, "just started");
  assert.match(problemText({ kind: "agent_offline", vmId: "a", target: "", detail: {} } as Parameters<typeof problemText>[0]).text, /can’t reach the internet/);
});

test("a channel is down when it is configured and neither connected nor polling cleanly", () => {
  const base = { type: "slack", configured: true, running: true, connected: false, reason: null };
  assert.equal(channelDown(base), true);
  assert.equal(channelDown({ ...base, connected: true }), false);
  assert.equal(channelDown({ ...base, configured: false }), false);
  // Telegram polls: running with no error, or only a network one, is up.
  assert.equal(channelDown({ ...base, type: "telegram" }), false);
  assert.equal(channelDown({ ...base, type: "telegram", reason: "network" }), false);
  assert.equal(channelDown({ ...base, type: "telegram", reason: "auth" }), true);
  assert.equal(channelDown({ ...base, type: "telegram", running: false }), true);
  // WhatsApp that never connected is waiting for its QR scan; one that did and dropped is down.
  assert.equal(channelDown({ ...base, type: "whatsapp", reason: null }), false);
  assert.equal(channelDown({ ...base, type: "whatsapp", reason: "logged_out", seen: false }), false);
  assert.equal(channelDown({ ...base, type: "whatsapp", reason: "logged_out", seen: true }), true);
});

test("disk: warning from 85%, error from 95%, and once open it stays until under 80%", () => {
  assert.equal(diskSeverity(84.9), null);
  assert.equal(diskSeverity(84.9, true), "warn");
  assert.equal(diskSeverity(80, true), "warn");
  assert.equal(diskSeverity(79.9, true), null);
  assert.equal(diskSeverity(85), "warn");
  assert.equal(diskSeverity(95), "err");
  assert.equal(diskSeverity(null), null);
  assert.equal(diskSeverity(Number.NaN), null);
});

test("app sign-in codes: sign-in errors, not every code that mentions a token", () => {
  for (const c of ["unauthorized", "invalid_token", "token_expired", "credential_refused", "AUTH_FAILED", "http_401"]) assert.ok(APP_AUTH_RE.test(c), c);
  for (const c of ["token_limit_exceeded", "max_tokens", "request_expired", "timeout", "rate_limited", ""]) assert.ok(!APP_AUTH_RE.test(c), c);
});

test("a cron job's runs count together, whatever run suffix the session has", () => {
  assert.equal(cronJobOf("agent:main:cron:daily:run:abc"), "agent:main:cron:daily");
  assert.equal(cronJobOf("agent:main:cron:daily"), "agent:main:cron:daily");
});

test("failed in a row: only the newest runs count", () => {
  const failed = (s: string) => s === "failed";
  assert.equal(failedInARow(["failed", "failed", "failed", "succeeded"], 3, failed), true);
  assert.equal(failedInARow(["failed", "succeeded", "failed", "failed"], 3, failed), false);
  assert.equal(failedInARow(["failed", "failed"], 3, failed), false);
});

test("every kind has a sentence, and every fix is a console path", () => {
  for (const kind of PROBLEM_KINDS) {
    const { text, fix } = problemText({ kind, vmId: "vm-1", target: "api.openai.com", reason: null, severity: "err", detail: {} });
    assert.ok(text.length > 10 && text.endsWith("."), kind);
    assert.ok(text !== "Something is wrong.", kind);
    if (fix) assert.match(fix.href, /^\/(dashboard|settings)/, kind);
  }
  assert.equal(problemText({ kind: "included_paused", vmId: null, target: "", reason: null, severity: "err", detail: {} }).fix, null);
});

test("wording names the provider, the channel and why", () => {
  const p = (kind: string, over: Partial<Parameters<typeof problemText>[0]> = {}) => problemText({ kind, vmId: "v", target: "", reason: null, severity: "err", detail: {}, ...over }).text;
  assert.equal(p("model_key_refused", { target: "api.openai.com" }), "OpenAI refused the agent's key.");
  assert.equal(p("model_no_credit", { target: "llm.example.com" }), "llm.example.com says the account has no credit left.");
  assert.equal(p("channel_disconnected", { reason: "auth", detail: { name: "telegram" } }), "Telegram is not connected: its token was refused.");
  assert.equal(p("channel_disconnected", { reason: "logged_out", detail: { name: "whatsapp" } }), "WhatsApp is not connected: it was logged out.");
  assert.equal(p("disk_full", { detail: { pct: 96.4 } }), "The disk is 96% full.");
  assert.equal(problemKey(null, "firewall_down", "firewall"), "-:firewall_down:firewall");
});

test("a model sign-in names the provider in plain words", () => {
  const t = (detail: Record<string, string | number | null>) => problemText({ kind: "model_signin_failed", vmId: null, target: "c1", reason: null, severity: "err", detail }).text;
  assert.equal(t({ name: "accounts@example.com", provider: "openai", credKind: "oauth" }), "The ChatGPT sign-in accounts@example.com stopped working.");
  assert.equal(t({ name: null, provider: "anthropic", credKind: "token" }), "The Claude sign-in stopped working.");
  assert.equal(t({ name: null, provider: "openai", credKind: "api_key" }), "The OpenAI key stopped working.");
  assert.equal(t({ name: "accounts@example.com" }), "The accounts@example.com sign-in stopped working.", "a row from before the provider was stored");
  assert.equal(credentialWords("openai_codex", "oauth"), "ChatGPT sign-in");
  assert.equal(credentialWords(undefined, "oauth"), null);
});

test("email: what each problem affects", () => {
  assert.equal(nameList(["a"]), "a");
  assert.equal(nameList(["a", "b"]), "a and b");
  assert.equal(nameList(["a", "b", "c"]), "a, b and c");
  assert.equal(nameList(["a", "b", "c", "d", "e"]), "a, b, c and 2 more");
  assert.equal(problemScope("model_signin_failed", null, ["ops-test"]), "Used by ops-test.");
  assert.equal(problemScope("google_signin_failed", null, []), "No agent uses it.");
  assert.equal(problemScope("firewall_down", null, []), "Affects every agent.");
  assert.equal(problemScope("disk_full", "vm-1", ["ops-test"]), null, "an agent's own problem shows its name instead");
});

test("email: the subject starts with the organization", () => {
  assert.equal(
    problemsEmailSubject("Acme", [{ agent: null, text: "The ChatGPT sign-in accounts@example.com stopped working." }]),
    "Acme: the ChatGPT sign-in accounts@example.com stopped working",
  );
  assert.equal(problemsEmailSubject("Acme", [{ agent: "ops-test", text: "Telegram is not connected." }]), "Acme, ops-test: Telegram is not connected");
  assert.equal(problemsEmailSubject("Acme", [1, 2, 3].map(() => ({ agent: null, text: "x." }))), "Acme: 3 things need your attention");
  assert.ok(problemsEmailSubject("Acme", [{ agent: null, text: "x".repeat(300) }]).length <= 120);
});

const candidate = (over: Partial<EmailCandidate> = {}): EmailCandidate => ({
  id: "p1",
  key: "vm:model_key_refused:api.openai.com",
  kind: "model_key_refused",
  severity: "err",
  firstSeenAt: new Date(at.getTime() - 2 * EMAIL_HOLD_MS),
  lastSeenAt: new Date(at.getTime() - MIN),
  openedAt: new Date(at.getTime() - EMAIL_HOLD_MS),
  emailedAt: null,
  emailedSeverity: null,
  ...over,
});

test("email: a problem open for half an hour is sent; a younger one waits", () => {
  assert.deepEqual(emailSelection([candidate()], null, at)?.fresh.map((p) => p.id), ["p1"]);
  assert.equal(emailSelection([candidate({ openedAt: new Date(at.getTime() - EMAIL_HOLD_MS + 1) })], null, at), null);
});

test("email: at most one a day", () => {
  const last = new Date(at.getTime() - EMAIL_EVERY_MS + MIN);
  assert.equal(emailSelection([candidate()], last, at), null);
  assert.ok(emailSelection([candidate()], new Date(at.getTime() - EMAIL_EVERY_MS), at));
});

test("email: only when something is new or worse; the rest is listed as still open", () => {
  const old = candidate({ id: "old", emailedAt: new Date(at.getTime() - 2 * EMAIL_EVERY_MS), emailedSeverity: "err" });
  assert.equal(emailSelection([old], null, at), null, "nothing new: no email");
  const worse = candidate({ id: "worse", key: "vm:disk_full:", kind: "disk_full", severity: "err", emailedAt: old.emailedAt, emailedSeverity: "warn" });
  const warn = candidate({ id: "warn", key: "vm:job_failing:j", kind: "job_failing", severity: "warn" });
  const picked = emailSelection([old, warn, worse], null, at)!;
  assert.deepEqual(picked.fresh.map((p) => p.id), ["worse", "warn"], "errors before warnings");
  assert.deepEqual(picked.still.map((p) => p.id), ["old"]);
});

test("email: included AI paused on our side, or used up (its own email says so), is never mailed", () => {
  assert.equal(emailSelection([candidate({ kind: "included_paused" })], null, at), null);
  assert.equal(emailSelection([candidate({ kind: "included_used_up" })], null, at), null);
});

test("email: refusals that stopped are not mailed; a rate limit must have lasted half an hour", () => {
  assert.equal(emailSelection([candidate({ lastSeenAt: new Date(at.getTime() - EMAIL_RECENT_MS - 1) })], null, at), null, "stopped 10 min ago");
  const burst = candidate({ kind: "model_rate_limited", severity: "warn", firstSeenAt: new Date(at.getTime() - 20 * MIN), lastSeenAt: new Date(at.getTime() - MIN) });
  assert.equal(emailSelection([burst], null, at), null, "a 20-minute burst");
  const long = { ...burst, firstSeenAt: new Date(at.getTime() - EMAIL_RATE_LIMIT_LASTED_MS - MIN) };
  assert.ok(emailSelection([long], null, at), "half an hour of rate limits");
  // A held state (not counted from traffic) needs no recent refusal.
  assert.ok(emailSelection([candidate({ kind: "mcp_signin_needed", lastSeenAt: new Date(at.getTime() - 3 * EMAIL_HOLD_MS) })], null, at));
});

test("email: a problem that closed and came back within a week is not news, unless it got worse", () => {
  const back = candidate({ id: "back" });
  assert.equal(emailSelection([back], null, at, new Map([[back.key, "err"]])), null);
  const worse = candidate({ id: "worse", key: "vm:disk_full:", kind: "disk_full", severity: "err" });
  assert.deepEqual(emailSelection([worse], null, at, new Map([[worse.key, "warn"]]))?.fresh.map((p) => p.id), ["worse"]);
  assert.ok(emailSelection([back], null, at, new Map([["another:key", "err"]])), "another key says nothing about this one");
});

test("a down OpenClaw: crashing and failed always, stopped only when nobody stopped it, after an update says so", () => {
  const now = new Date("2026-11-15T12:00:00Z");
  const quiet = { stoppedOnPurpose: false, lastUpdateAt: null, now };
  assert.equal(openclawDownReason("running", quiet), null);
  assert.equal(openclawDownReason("crashing", quiet), "crashing");
  assert.equal(openclawDownReason("failed", { ...quiet, stoppedOnPurpose: true }), "failed");
  assert.equal(openclawDownReason("stopped", quiet), "stopped");
  assert.equal(openclawDownReason("stopped", { ...quiet, stoppedOnPurpose: true }), null);
  const updated = new Date(now.getTime() - 60 * 60_000);
  assert.equal(openclawDownReason("crashing", { ...quiet, lastUpdateAt: updated }), "after_update");
  assert.equal(openclawDownReason("crashing", { ...quiet, lastUpdateAt: new Date(now.getTime() - AFTER_UPDATE_MS - 1) }), "crashing");
  const text = (reason: string) => problemText({ kind: "openclaw_down", vmId: "vm1", target: "", reason, severity: "err", detail: {} });
  assert.match(text("after_update").text, /since the last update/);
  assert.match(text("stopped").text, /nobody stopped it/);
  assert.equal(text("stopped").fix?.href, "/dashboard/agents/vm1#doctor");
});

test("a server that stopped unexpectedly: the agent's opens Doctor, the firewall's the Firewall page", () => {
  const p = (target: string, reason: string, vmId: string | null) => problemText({ kind: "stopped_unexpectedly", vmId, target, reason, severity: "err", detail: {} });
  assert.match(p("server", "provider", "vm1").text, /powered off at Hetzner/);
  assert.equal(p("server", "inside", "vm1").fix?.href, "/dashboard/agents/vm1#doctor");
  assert.match(p("firewall", "inside", null).text, /firewall’s server shut down by itself/);
  assert.equal(p("firewall", "inside", null).fix?.href, "/dashboard/firewall");
});

test("a Docker server whose pages port is taken says so, with where to fix it", () => {
  const sentence = "Another program is using port 443 on this machine, so agents’ pages can’t open.";
  const t = problemText({ kind: "docker_pages_port_taken", vmId: null, target: "host-1", reason: "taken", severity: "err", detail: { problem: sentence } });
  assert.equal(t.text, sentence);
  assert.equal(t.fix?.href, "/settings/private-cloud");
  assert.equal(problemScope("docker_pages_port_taken", null, []), "Affects every agent on that Docker server.");
});
