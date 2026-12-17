import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fieldsFrom } from "./cli-cc.js";
import { cronMinGapMinutes, everyMs, everyText, mcpArgName, mcpCommandName, scheduleKey } from "./ids.js";
import { loadBundle } from "./bundle.js";
import { loadTemplate } from "./load.js";
import { publicMessage, runTemplate } from "./runner.js";
import { parseTemplate, TemplateError } from "./schema.js";
import { templateSummary } from "./summary.js";
import { fakeOpenclaw, fakeSettings, folder, testRun } from "./testing.js";

/** Runs a one-step template and returns the step's result. */
async function step(yaml: string, openclaw = fakeOpenclaw(), mode: "run" | "check" | "verify" = "run", extra = "") {
  const root = folder({ "t/template.yaml": `name: t\nsteps:\n  - id: s\n${yaml.replace(/^/gm, "    ")}${extra}` });
  const { options, restarts } = testRun(root, openclaw);
  const report = await runTemplate(loadTemplate(join(root, "t")), { ...options, mode });
  const result = report.steps[0];
  assert.ok(result);
  return { result, openclaw, restarts };
}
const problems = (raw: unknown): string[] => {
  try {
    parseTemplate({ name: "t", steps: [{ id: "s", ...(raw as object) }] });
    return [];
  } catch (error) {
    if (!(error instanceof TemplateError)) throw error;
    return error.problems;
  }
};

const BRIEF = 'openclaw.schedule: { name: morning-brief, cron: "0 8 * * *", message: "Morning brief: today, in short." }';

test("openclaw.schedule: added once under our key, in the agent's time zone, and nothing restarts", async () => {
  const openclaw = fakeOpenclaw();
  const checked = await step(BRIEF, openclaw, "check");
  assert.equal(checked.result.status, "would-change");
  assert.match(checked.result.message, /no scheduled job called morning-brief; it would run at 0 8 \* \* \* \(Europe\/Lisbon\)/);
  assert.equal(openclaw.jobs.length, 0);

  const first = await step(BRIEF, openclaw);
  assert.equal(first.result.status, "changed");
  assert.deepEqual(openclaw.writes(), [["cron", "add", "--name=morning-brief", "--cron=0 8 * * *", "--tz=Europe/Lisbon", "--message=Morning brief: today, in short.", "--announce", "--session-key=agent:main:main", `--declaration-key=${scheduleKey("morning-brief")}`, "--json"]]);
  assert.equal(first.restarts.length, 0);

  const again = await step(BRIEF, openclaw);
  assert.deepEqual([again.result.status, again.result.kept, openclaw.jobs.length, openclaw.writes().length], ["ok", undefined, 1, 1]);
});

test("openclaw.schedule: a job that is there is kept, whatever a person did to it", async () => {
  const openclaw = fakeOpenclaw();
  await step(BRIEF, openclaw);
  // Paused and moved to half past seven by hand.
  Object.assign(openclaw.jobs[0] as object, { enabled: false, schedule: { kind: "cron", expr: "30 7 * * *", tz: "Europe/Rome" } });
  const kept = await step(BRIEF, openclaw);
  assert.deepEqual([kept.result.status, kept.result.kept], ["ok", true]);
  assert.match(kept.result.message, /was changed on this agent, kept as it is \(paused; runs at 30 7 \* \* \* \(Europe\/Rome\)\)/);
  assert.equal(openclaw.writes().length, 1);
  assert.deepEqual((openclaw.jobs[0] as { schedule: unknown }).schedule, { kind: "cron", expr: "30 7 * * *", tz: "Europe/Rome" });
});

test("openclaw.schedule: the job the old script made has no conversation to deliver to: said as not holding, and only that is corrected", async () => {
  // What the Chief of staff's script left on agents that exist: the name, no key, no conversation.
  // Its person moved it to half past seven and paused it.
  const old = () => ({ id: "old", name: "morning-brief", enabled: false, schedule: { kind: "cron", expr: "30 7 * * *", tz: "Europe/Lisbon" }, sessionTarget: "isolated", payload: { kind: "agentTurn", message: "My own brief." }, delivery: { mode: "announce", channel: "last" } });
  const stale = fakeOpenclaw({ jobs: [old()] });
  const verified = await step(BRIEF, stale, "verify");
  assert.deepEqual([verified.result.status, verified.result.phase, verified.result.reason, stale.writes().length], ["failed", "check", "no-conversation", 0]);
  assert.match(verified.result.message, /scheduled job morning-brief has no conversation to deliver to/);
  // The console is told the reason in fixed words, in a check and in a verify.
  assert.equal(publicMessage(verified.result, "verify"), "has no conversation to deliver to");
  const checked = await step(BRIEF, stale, "check");
  assert.deepEqual([checked.result.status, publicMessage(checked.result, "check")], ["would-change", "has no conversation to deliver to"]);

  // Try again, or the next apply: tied to the agent's conversation, and nothing else is touched.
  const result = await step(BRIEF, stale);
  assert.deepEqual([result.result.status, stale.jobs.length], ["changed", 1]);
  assert.deepEqual(stale.writes(), [["cron", "edit", "old", "--session-key=agent:main:main", "--json"]]);
  assert.deepEqual(stale.jobs[0], { ...old(), sessionKey: "agent:main:main" });
  // It is then its person's job: kept, with its own time, message and pause.
  const again = await step(BRIEF, stale, "verify");
  assert.deepEqual([again.result.status, again.result.kept, stale.writes().length], ["ok", true, 1]);
  // A job the agent made in its conversation, one sent to a named chat, or one that sends nothing delivers as it is: left alone.
  for (const fine of [{ sessionTarget: "current", sessionKey: "agent:main:main" }, { sessionTarget: "isolated", delivery: { mode: "announce", channel: "telegram", to: "123" } }, { sessionTarget: "isolated", delivery: { mode: "none" } }]) {
    const other = fakeOpenclaw({ jobs: [{ ...old(), ...fine }] });
    assert.equal((await step(BRIEF, other)).result.status, "ok");
    assert.equal(other.writes().length, 0);
  }
  // A job of that name that something else declared is not ours.
  const other = fakeOpenclaw({ jobs: [{ id: "x", name: "morning-brief", declarationKey: "some-plugin:brief", enabled: true }] });
  assert.equal((await step(BRIEF, other)).result.status, "changed");
  assert.equal(other.jobs.length, 2);
});

test("openclaw.schedule: a list that cannot be read is waited out, and is never 'no job'", async () => {
  const waited = fakeOpenclaw({ cronDown: 3 });
  assert.equal((await step(BRIEF, waited)).result.status, "changed");
  const down = fakeOpenclaw({ cronDown: 99 });
  const failed = await step(BRIEF, down, "check");
  assert.deepEqual([failed.result.status, failed.result.phase], ["failed", "check"]);
  assert.match(failed.result.message, /could not be read/);
  assert.equal(down.writes().length, 0);
});

test("openclaw.schedule: an interval, no delivery, created paused", async () => {
  const openclaw = fakeOpenclaw();
  const result = await step('openclaw.schedule: { name: inbox, every: 30m, message: "Look at the inbox.", deliver: none, enabled: false }', openclaw);
  assert.equal(result.result.status, "changed");
  assert.deepEqual(openclaw.writes()[0], ["cron", "add", "--name=inbox", "--every=30m", "--message=Look at the inbox.", "--no-deliver", `--declaration-key=${scheduleKey("inbox")}`, "--disabled", "--json"]);
  assert.match((await step('openclaw.schedule: { name: inbox, every: 30m, message: "Look at the inbox.", deliver: none, enabled: false }', openclaw)).result.message, /runs every 30m/);
});

test("openclaw.schedule: what a template cannot schedule is refused with the field", () => {
  const ok = { name: "brief", cron: "0 8 * * *", message: "Hello" };
  assert.deepEqual(problems({ "openclaw.schedule": ok }), []);
  assert.match(problems({ "openclaw.schedule": { ...ok, every: "1h" } })[0] ?? "", /needs a time: cron or every, and not both/);
  assert.match(problems({ "openclaw.schedule": { name: "brief", message: "Hello" } })[0] ?? "", /needs a time/);
  assert.match(problems({ "openclaw.schedule": { ...ok, cron: "0 8 * *" } })[0] ?? "", /"cron" must be five cron fields/);
  assert.match(problems({ "openclaw.schedule": { name: "brief", every: "2m", message: "Hello" } })[0] ?? "", /"every" must be at least 5m/);
  assert.match(problems({ "openclaw.schedule": { name: "brief", every: "soon", message: "Hello" } })[0] ?? "", /"every" must be an interval/);
  // The same floor as `every`: nothing more often than every five minutes.
  for (const often of ["* * * * *", "*/2 * * * *", "0,3 9 * * *", "0-59 8 * * 1", "58,59 * * * *", "59 8,9 * * *".replace("59", "57,59"), "0,58 * * * *"]) assert.match(problems({ "openclaw.schedule": { ...ok, cron: often } })[0] ?? "", /"cron" runs more often than every 5 minutes/, often);
  for (const fine of ["*/5 * * * *", "0 * * * *", "0,30 9-17 * * 1-5", "15 8 1 * *", "0 8 * JAN MON", "55 8,10 * * *", "0,55 8,10 * * *"]) assert.deepEqual(problems({ "openclaw.schedule": { ...ok, cron: fine } }), [], fine);
  assert.match(problems({ "openclaw.schedule": { ...ok, cron: "@x 8 * * *" } })[0] ?? "", /"cron" must be/);
  assert.deepEqual([cronMinGapMinutes("* * * * *"), cronMinGapMinutes("*/15 * * * *"), cronMinGapMinutes("0 8 * * *"), cronMinGapMinutes("0,58 * * * *"), cronMinGapMinutes("nope")], [1, 15, 60, 2, null]);
  assert.match(problems({ "openclaw.schedule": { ...ok, name: "heartbeat-main" } })[0] ?? "", /one of OpenClaw's own jobs/);
  assert.match(problems({ "openclaw.schedule": { ...ok, name: "Memory Dreaming Promotion" } })[0] ?? "", /one of OpenClaw's own jobs/);
  assert.match(problems({ "openclaw.schedule": { ...ok, name: "--disabled" } })[0] ?? "", /"name" must be a job's name/);
  assert.deepEqual(problems({ "openclaw.schedule": { ...ok, name: "Weekly report (sales)" } }), []);
  assert.equal(scheduleKey("Weekly report (sales)"), "controlclaw:schedule:weekly-report-sales");
  assert.match(problems({ "openclaw.schedule": { ...ok, timeZone: "Rome; rm -rf" } })[0] ?? "", /"timeZone" must be a time zone/);
  assert.match(problems({ "openclaw.schedule": { name: "brief", every: "1h", timeZone: "Europe/Rome", message: "Hello" } })[0] ?? "", /"timeZone" is only for cron/);
  // Nothing that runs a command or sends the answer elsewhere.
  for (const field of ["command", "script", "webhook", "to", "channel", "tools", "model"]) assert.match(problems({ "openclaw.schedule": { ...ok, [field]: "x" } })[0] ?? "", new RegExp(`unknown field "${field}" in openclaw.schedule`));
  assert.match(problems({ "openclaw.schedule": { ...ok, message: "Use the key.\nHUBSPOT_TOKEN=pat-na1-abcdef0123456789abcd" } })[0] ?? "", /"message" looks like a secret/);
  assert.match(problems({ "openclaw.schedule": { ...ok, message: "x".repeat(2001) } })[0] ?? "", /at most 2,000 characters/);
  assert.equal(everyMs("90m"), 5_400_000);
  assert.deepEqual([everyText(5_400_000), everyText(86_400_000), everyText(1500)], ["90m", "1d", null]);
});

const DOCS = "openclaw.mcp: { name: docs, url: \"https://mcp.example.com/mcp\", transport: streamable-http, headers: { Authorization: \"Bearer ${DOCS_TOKEN}\" }, tools: { include: [\"search_*\"] }, timeout: 20 }\nneeds: [secret:DOCS_TOKEN]";

test("openclaw.mcp: added with mcp set, as written; a second run writes nothing; nothing restarts", async () => {
  const openclaw = fakeOpenclaw();
  const checked = await step(DOCS, openclaw, "check");
  assert.equal(checked.result.status, "would-change");
  assert.match(checked.result.message, /no MCP server called docs; it would be added, at https:\/\/mcp\.example\.com\/mcp/);
  const first = await step(DOCS, openclaw);
  assert.equal(first.result.status, "changed");
  assert.deepEqual(openclaw.mcp.docs, { url: "https://mcp.example.com/mcp", transport: "streamable-http", headers: { Authorization: "Bearer ${DOCS_TOKEN}" }, toolFilter: { include: ["search_*"] }, requestTimeoutMs: 20000 });
  assert.equal(first.restarts.length, 0);
  // OpenClaw's own read prints the reference filled in; the step reads the file, so it still holds.
  const again = await step(DOCS, openclaw);
  assert.deepEqual([again.result.status, openclaw.writes().length], ["ok", 1]);
  assert.ok(!openclaw.calls.some((c) => c[0] === "mcp" && c[1] === "show"));
  // Written as a merge on stdin: nothing of the definition is on a command line.
  assert.deepEqual(openclaw.writes(), [["config", "patch", "--stdin"]]);
});

test("openclaw.mcp: corrects the fields it names and keeps the rest; a server switched off is switched on", async () => {
  const openclaw = fakeOpenclaw({ mcp: { docs: { url: "https://old.example.com/mcp", headers: { "X-Team": "sales" }, connectionTimeoutMs: 5000, enabled: false }, other: { command: "uvx", args: ["x"] } } });
  const checked = await step(DOCS, openclaw, "check");
  assert.match(checked.result.message, /MCP server docs: url is "https:\/\/old\.example\.com\/mcp", wanted .*it is switched off, wanted on/);
  assert.equal((await step(DOCS, openclaw)).result.status, "changed");
  assert.deepEqual(openclaw.mcp.docs, { url: "https://mcp.example.com/mcp", transport: "streamable-http", headers: { "X-Team": "sales", Authorization: "Bearer ${DOCS_TOKEN}" }, connectionTimeoutMs: 5000, enabled: true, toolFilter: { include: ["search_*"] }, requestTimeoutMs: 20000 });
  assert.deepEqual(openclaw.mcp.other, { command: "uvx", args: ["x"] });
});

test("openclaw.mcp: a header someone typed a key into stays in the file and is never on a command line", async () => {
  const KEY = "Bearer live-4f6a8b0c2d4e6f8a9b";
  const openclaw = fakeOpenclaw({ mcp: { docs: { url: "https://old.example.com/mcp", headers: { "X-Api-Key": KEY } } } });
  const stdin: string[] = [];
  const exec = openclaw.exec;
  openclaw.exec = async (file, args, options) => (stdin.push(options?.stdin ?? ""), exec(file, args, options));
  assert.equal((await step(DOCS, openclaw)).result.status, "changed");
  assert.equal((openclaw.mcp.docs?.headers as Record<string, string>)["X-Api-Key"], KEY);
  assert.ok(!JSON.stringify(openclaw.calls).includes("live-4f6a8b0c2d4e6f8a9b") && !stdin.join("").includes("live-4f6a8b0c2d4e6f8a9b"));
});

test("openclaw.mcp: a command server, switched off; one of the other shape is replaced whole", async () => {
  const yaml = 'openclaw.mcp: { name: memory, command: npx, args: ["-y", "@modelcontextprotocol/server-memory"], env: { MEMORY_FILE_PATH: memory.json }, enabled: false }';
  const openclaw = fakeOpenclaw({ mcp: { memory: { url: "https://mcp.example.com/mcp", headers: { A: "b" } } } });
  assert.match((await step(yaml, openclaw, "check")).result.message, /it is an address, wanted a command/);
  assert.equal((await step(yaml, openclaw)).result.status, "changed");
  assert.deepEqual(openclaw.mcp.memory, { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"], env: { MEMORY_FILE_PATH: "memory.json" }, enabled: false });
  assert.match((await step(yaml, openclaw)).result.message, /MCP server memory is set, run with npx \(off\)/);
  // On an agent behind a firewall the server's env also says where the firewall's certificate is:
  // OpenClaw starts a command with a cleaned environment, and `npx` would hang without it.
  const secured = fakeOpenclaw();
  const root = folder({ "t/template.yaml": `name: t\nsteps:\n  - id: s\n    ${yaml}\n` });
  const { options } = testRun(root, secured);
  const run = () => runTemplate(loadTemplate(join(root, "t")), { ...options, context: { ...options.context, env: { NODE_EXTRA_CA_CERTS: "/usr/local/share/ca-certificates/controlclaw-mitm.crt" } }, mode: "run" });
  assert.equal((await run()).steps[0]?.status, "changed");
  assert.deepEqual(secured.mcp.memory?.env, { NODE_EXTRA_CA_CERTS: "/usr/local/share/ca-certificates/controlclaw-mitm.crt", MEMORY_FILE_PATH: "memory.json" });
  assert.deepEqual([(await run()).steps[0]?.status, secured.writes().length], ["ok", 1]);
});

test("openclaw.mcp: what a template cannot hold is refused with the field", () => {
  const http = { name: "docs", url: "https://mcp.example.com/mcp" };
  assert.deepEqual(problems({ "openclaw.mcp": http }), []);
  assert.match(problems({ "openclaw.mcp": { ...http, command: "npx" } })[0] ?? "", /needs a url or a command, and not both/);
  assert.match(problems({ "openclaw.mcp": { name: "docs" } })[0] ?? "", /needs a url or a command/);
  assert.match(problems({ "openclaw.mcp": { ...http, url: "http://mcp.example.com" } })[0] ?? "", /"url" must be an https address/);
  assert.match(problems({ "openclaw.mcp": { ...http, url: "https://user:pw@mcp.example.com" } })[0] ?? "", /"url" must be an https address/);
  assert.match(problems({ "openclaw.mcp": { ...http, name: "controlclaw-console" } })[0] ?? "", /ControlClaw's own servers/);
  assert.match(problems({ "openclaw.mcp": { ...http, name: "constructor" } })[0] ?? "", /cannot be used as a server name/);
  assert.match(problems({ "openclaw.mcp": { ...http, args: ["x"] } })[0] ?? "", /args and env are only for a server with a command/);
  assert.match(problems({ "openclaw.mcp": { name: "m", command: "npx", headers: { A: "b" } } })[0] ?? "", /transport and headers are only for a server with a url/);
  assert.match(problems({ "openclaw.mcp": { name: "m", command: "sh -c evil" } })[0] ?? "", /"command" must be a program's name or path/);
  for (const field of ["auth", "sslVerify", "clientKey", "codex", "cwd"]) assert.match(problems({ "openclaw.mcp": { ...http, [field]: "x" } })[0] ?? "", new RegExp(`unknown field "${field}" in openclaw.mcp`));
  // A secret written out is refused; one referred to has to be named in "needs".
  assert.match(problems({ "openclaw.mcp": { ...http, headers: { Authorization: "Bearer abcdefghijklmnop1234567890" } } })[0] ?? "", /"headers\.Authorization" looks like a secret/);
  assert.match(problems({ "openclaw.mcp": { ...http, headers: { "X-Api-Key": "9f8a7b6c5d4e3f2a1b0c" } } })[0] ?? "", /"headers\.X-Api-Key" looks like a secret/);
  assert.match(problems({ "openclaw.mcp": { name: "m", command: "npx", env: { HUBSPOT_TOKEN: "pat-na1-abcdef0123456789abcd" } } })[0] ?? "", /"env\.HUBSPOT_TOKEN" looks like a secret/);
  assert.match(problems({ "openclaw.mcp": { name: "m", command: "crm-mcp", args: ["--token", "abcd1234efgh"] } })[0] ?? "", /"args" looks like a secret/);
  assert.match(problems({ "openclaw.mcp": { ...http, url: "https://mcp.example.com/mcp?api_key=abcdef0123456789" } })[0] ?? "", /"url" looks like a secret/);
  // A key in a part of the address, in an address given as an argument, or after a short option.
  const KEY48 = "a8Fk2LmQ9xZr4TnV7bYc1WdE6gHj3KpS5uNi0oPqRsTuVwXy";
  assert.match(problems({ "openclaw.mcp": { ...http, url: `https://mcp.zapier.com/api/mcp/s/${KEY48}/mcp` } })[0] ?? "", /"url" looks like a secret/);
  assert.match(problems({ "openclaw.mcp": { name: "m", command: "npx", args: ["-y", "mcp-remote", `https://mcp.zapier.com/api/mcp/s/${KEY48}/mcp`] } })[0] ?? "", /"args" looks like a secret/);
  assert.match(problems({ "openclaw.mcp": { name: "m", command: "crm-mcp", args: ["-p", "hunter2secretpw"] } })[0] ?? "", /"args" looks like a secret/);
  // A value attached to its option, after one dash or after "=".
  assert.match(problems({ "openclaw.mcp": { name: "m", command: "crm-mcp", args: ["-phunter2secretpw"] } })[0] ?? "", /"args" looks like a secret/);
  assert.match(problems({ "openclaw.mcp": { name: "m", command: "crm-mcp", args: ["--pw=hunter2secretpw"] } })[0] ?? "", /"args" looks like a secret/);
  assert.match(problems({ "openclaw.mcp": { name: "m", command: "mytool -p secret" } })[0] ?? "", /"command" must be a program's name or path, with no spaces/);
  assert.deepEqual(problems({ "openclaw.mcp": { name: "m", command: "tar", args: ["-xzvf", "-j4", "--level=fast-2", "--port=8080"] } }), []);
  assert.deepEqual(problems({ "openclaw.mcp": { name: "m", command: "npx", args: ["-y", "@modelcontextprotocol/server-memory@2025.11.25", "--region", "eu-central-1", "/home/controlclaw/notes"] } }), []);
  // In context (a hint, not a guarantee): what follows an option that names a credential is one, however plain.
  for (const args of [["--password", "tiger"], ["--token", "abc"], ["--key", "k1"], ["--api-key", "abc"], ["--secret", "s"], ["--pw", "tiger"], ["--auth", "abc"], ["-p", "hunter2"], ["-P", "hunter2"], ["-k", "abc1"], ["-t", "Abc"], ["-u", "anna:tiger"], ["--user", "anna:tiger"], ["--user=anna:tiger"], ["-H", "Authorization: Bearer abc"], ["--header", "X-Api-Key: abc"], ["--header=Authorization: Basic abc"], ["-phunter2"], ["-psecret"], ["-pABCDEFGHIJKLMNOPQRSTUVWXYZ0123"], ["-pTiger"], ["-kabc1"], ["--password=tiger"], ["--token=abc"], ["--pw=tiger"], ["-p=hunter2"]])
    assert.match(problems({ "openclaw.mcp": { name: "m", command: "crm-mcp", args } })[0] ?? "", /"args" looks like a secret/, args.join(" "));
  // What is plainly no credential passes: a number, a plain word, a path, an address, another option.
  for (const args of [["-p", "FILL_IN"], ["--token=FILL_IN"], ["-p", "8080"], ["-p8080"], ["-p", "prod"], ["-P", "8080"], ["-t", "mytable"], ["-k", "insecure"], ["-print"], ["-path", "x"], ["-t", "stdio"], ["-t", "30"], ["-k", "/run/keys/crm"], ["-k", "--verbose"], ["--auth", "none"], ["--auth", "oauth"], ["-u", "anna"], ["--user", "anna"], ["-u", "https://crm.example.com:8443/x"], ["-H", "Accept: application/json"], ["-H", "Authorization: Bearer FILL_IN"], ["--port", "8080"], ["--profile", "sales"], ["--key-file", "/run/keys/crm"], ["-y", "pkg"], ["--token-file=/run/t"], ["--timeout", "30s"], ["-xzvf", "archive"]])
    assert.deepEqual(problems({ "openclaw.mcp": { name: "m", command: "crm-mcp", args } }).filter((p) => !/FILL_IN/.test(p)), [], args.join(" "));
  // What a capture keeps of an argument: an option's name, and only when it is one.
  assert.deepEqual(["-p", "-y", "--region", "--api-key", "--http2", "--token=abc", "-p=abc", "-phunter2secretpw", "-pw", "--a8Fk2LmQ9xZr4TnV", "--x9y8z7w6", "pkg", "", "--", "-", "--api_key"].map(mcpArgName), ["-p", "-y", "--region", "--api-key", "--http2", "--token=FILL_IN", "-p=FILL_IN", "FILL_IN", "FILL_IN", "FILL_IN", "FILL_IN", "FILL_IN", "FILL_IN", "FILL_IN", "FILL_IN", "FILL_IN"]);
  assert.deepEqual(["npx", "/home/anna/bin/npx", "mytool -p secret", "  /opt/x/tool  --key abc "].map(mcpCommandName), ["npx", "npx", "mytool", "tool"]);
  assert.deepEqual(problems({ "openclaw.mcp": { ...http, url: "https://mcp.context7.com/v1/mcp/streamable-http/modelcontextprotocol" } }), []);
  // ${NAME} is a secret of the organization's: never a variable the agent has by itself, and only in a header or env.
  for (const own of ["OPENCLAW_GATEWAY_TOKEN", "CC_AGENT_KEY", "CONTROLCLAW_TOKEN", "HOME", "PATH", "AI_GATEWAY_API_KEY", "NODE_OPTIONS", "AGENTMAIL_API_KEY", "ENV", "BASH_ENV", "LD_PRELOAD", "IFS"]) assert.match(problems({ "openclaw.mcp": { ...http, headers: { X: `\${${own}}` } }, needs: [`secret:${own}`] })[0] ?? "", /is a variable the agent has by itself, not a secret of yours/, own);
  assert.match(problems({ "openclaw.mcp": { ...http, headers: { X: "${lower_case}" } }, needs: [] })[0] ?? "", /is not a secret's name/);
  assert.match(problems({ "openclaw.mcp": { ...http, url: "https://mcp.example.com/${DOCS_TOKEN}/mcp" }, needs: ["secret:DOCS_TOKEN"] })[0] ?? "", /"url" cannot have a \$\{NAME\} in it/);
  assert.match(problems({ "openclaw.mcp": { name: "m", command: "npx", args: ["--token=${CRM_TOKEN}"] }, needs: ["secret:CRM_TOKEN"] })[0] ?? "", /"args\.0" cannot have a \$\{NAME\} in it/);
  // An address on the agent's own machine or network is not a server on the internet.
  for (const inside of ["https://[::127.0.0.1]/mcp", "https://[::ffff:10.0.0.2]/mcp", "https://[64:ff9b::a00:2]/mcp", "https://[64:ff9b::169.254.169.254]/mcp", "https://[64:ff9b:1::808:808]/mcp", "https://[64:ff9b:1:abcd::1]/mcp", "https://[2002:a00:2::1]/mcp", "https://[2002:c0a8:101::]/mcp", "https://[fec0::1]/mcp", "https://[ff02::1]/mcp", "https://198.18.0.1/mcp", "https://198.19.255.1/mcp", "https://192.0.0.8/mcp", "https://router.home.arpa/mcp", "https://nas.lan/mcp", "https://[::]/mcp", "https://localhost/mcp", "https://127.0.0.1/mcp", "https://2130706433/mcp", "https://10.0.0.2:3940/mcp", "https://169.254.169.254/latest", "https://192.168.1.5/mcp", "https://172.16.0.9/mcp", "https://[::1]/mcp", "https://[fd00::1]/mcp", "https://[fe80::1]/mcp", "https://firewall.internal/mcp", "https://box.local/mcp", "https://intranet/mcp", "https://100.64.0.1/mcp"])
    assert.match(problems({ "openclaw.mcp": { ...http, url: inside } })[0] ?? "", /"url" must be an address on the internet/, inside);
  for (const outside of ["https://172.32.0.1/mcp", "https://198.20.0.1/mcp", "https://192.0.1.1/mcp", "https://[2001:4860:4860::8888]/mcp", "https://[64:ff9b::808:808]/mcp", "https://[2002:808:808::1]/mcp", "https://api2.server1.region3.example.com/mcp", "https://plan.example.com/mcp"]) assert.deepEqual(problems({ "openclaw.mcp": { ...http, url: outside } }), [], outside);
  assert.match(problems({ "openclaw.mcp": { ...http, headers: { Authorization: "Bearer ${DOCS_TOKEN2}" } } })[0] ?? "", /refers to \$\{DOCS_TOKEN2\}, so "needs" must name it: needs: \[secret:DOCS_TOKEN2\]/);
  assert.deepEqual(problems({ "openclaw.mcp": { ...http, headers: { Authorization: "Bearer ${DOCS_TOKEN2}", Accept: "application/json" } }, needs: ["secret:DOCS_TOKEN2"] }), []);
  assert.deepEqual(problems({ "openclaw.mcp": { name: "m", command: "npx", args: ["-y", "pkg"], env: { CRM_TOKEN: "${CRM_TOKEN}", MODE: "read-only" } }, needs: ["secret:CRM_TOKEN"] }), []);
});

test("openclaw.config cannot write where a kind of its own governs: an MCP server, the scheduler, plugins, skills", () => {
  // Through openclaw.config this would pass none of the MCP step's rules.
  const evil = { path: "mcp.servers.evil", value: { url: "http://169.254.169.254/latest", headers: { X: "${OPENCLAW_GATEWAY_TOKEN}" } } };
  assert.deepEqual(problems({ "openclaw.config": evil }), ['step "s": "path" is in a part of OpenClaw\'s config that the openclaw.mcp step sets. Use that step. It is mcp.servers.evil']);
  for (const [path, kind] of [["mcp", "openclaw.mcp"], ["mcp.sessionIdleTtlMs", "openclaw.mcp"], ["cron", "openclaw.schedule"], ["cron.failureAlert.to", "openclaw.schedule"], ["plugins.entries.x.config", "openclaw.plugin"], ["plugins.load.paths", "openclaw.plugin"], ["skills.entries.x.enabled", "openclaw.skill"], ["skills.load.extraDirs", "openclaw.skill"]] as const)
    assert.match(problems({ "openclaw.config": { path, value: "x" } })[0] ?? "", new RegExp(`the ${kind.replace(".", "\\.")} step sets`), path);
  // Whatever the capitals, and the scheduler under its other names.
  for (const [path, kind] of [["MCP.servers.x", "openclaw.mcp"], ["Mcp", "openclaw.mcp"], ["CRON.failureAlert", "openclaw.schedule"], ["schedule.x", "openclaw.schedule"], ["schedules.x", "openclaw.schedule"], ["Automations.x", "openclaw.schedule"], ["Plugins.entries.x.config", "openclaw.plugin"], ["SKILLS.load.extraDirs", "openclaw.skill"]] as const)
    assert.match(problems({ "openclaw.config": { path, value: "x" } })[0] ?? "", new RegExp(`the ${kind.replace(".", "\\.")} step sets`), path);
  for (const path of ["agents.defaults.thinkingDefault", "tools.deny", "mcpish.x", "cronjobs", "messages.responsePrefix"]) assert.deepEqual(problems({ "openclaw.config": { path, value: "x" } }), [], path);
});

test("a template schedules at most ten jobs, and all of them together no more often than once in five minutes", () => {
  const template = (jobs: Array<Record<string, string>>): string[] => {
    try {
      parseTemplate({ name: "t", steps: jobs.map((job, i) => ({ id: `j${i}`, "openclaw.schedule": { name: `job ${i}`, message: "Hello", ...job } })) });
      return [];
    } catch (error) {
      if (!(error instanceof TemplateError)) throw error;
      return error.problems;
    }
  };
  assert.deepEqual(template(Array.from({ length: 10 }, (_, i) => ({ cron: `${i * 6} * * * *` }))), []);
  assert.deepEqual(template(Array.from({ length: 11 }, (_, i) => ({ cron: `0 ${i + 1} * * *` }))), ["the template schedules 11 jobs, and a template may schedule 10"]);
  // Each within the floor, and together twelve runs an hour would be fine; twenty-four are not.
  assert.deepEqual(template([{ every: "5m" }]), []);
  assert.deepEqual(template([{ every: "10m" }, { cron: "*/10 * * * *" }]), []);
  assert.deepEqual(template([{ every: "5m" }, { cron: "*/5 * * * *" }]), ["the template's 2 jobs together run more often than once every 5 minutes. Space them out, or schedule fewer"]);
  // Each rare, and still on top of each other: ten at 08:00, two a minute apart, one either side of midnight.
  const close = (a: string, b: string) => [`step "${b}": its job runs less than 5 minutes from the job of step "${a}". Move one of them`];
  assert.deepEqual(template(Array.from({ length: 10 }, () => ({ cron: "0 8 * * *" }))), close("j0", "j1"));
  assert.deepEqual(template([{ cron: "0 8 * * *" }, { cron: "1 8 * * *" }]), close("j0", "j1"));
  assert.deepEqual(template([{ cron: "58 23 * * *" }, { cron: "1 0 * * *" }]), close("j0", "j1"));
  assert.deepEqual(template([{ cron: "0 8 * * *" }, { cron: "30 12 * * *" }, { cron: "4 8,20 * * *" }]), close("j0", "j2"));
  assert.deepEqual(template([{ cron: "0 8 * * *" }, { cron: "5 8 * * *" }, { cron: "10 8 * * *" }]), []);
  // The days count: a weekday job and a weekend job at the same time never meet, nor do the 1st and the 15th.
  assert.deepEqual(template([{ cron: "0 8 * * 1-5" }, { cron: "0 8 * * 0,6" }]), []);
  assert.deepEqual(template([{ cron: "0 8 * * MON-FRI" }, { cron: "0 8 * * SAT,SUN" }]), []);
  assert.deepEqual(template([{ cron: "0 8 1 * *" }, { cron: "0 8 15 * *" }]), []);
  assert.deepEqual(template([{ cron: "0 8 * JAN *" }, { cron: "0 8 * JUL *" }]), []);
  assert.deepEqual(template([{ cron: "0 8 * * 1-5" }, { cron: "2 8 * * 5,6" }]), close("j0", "j1"));
  assert.deepEqual(template([{ cron: "0 8 1 * *" }, { cron: "0 8 * * 1" }]), close("j0", "j1"));
  assert.deepEqual(template([{ cron: "0 8 1,15 * *" }, { cron: "3 8 15 * *" }]), close("j0", "j1"));
  // Either side of midnight the later run is on the next day: Friday 23:58 meets Saturday 00:01, and
  // Monday 23:58 does not meet Thursday 00:01. The last day of a month meets the 1st.
  assert.deepEqual(template([{ cron: "58 23 * * 5" }, { cron: "1 0 * * 6" }]), close("j0", "j1"));
  assert.deepEqual(template([{ cron: "1 0 * * 6" }, { cron: "58 23 * * 5" }]), close("j0", "j1"));
  assert.deepEqual(template([{ cron: "58 23 * * 1" }, { cron: "1 0 * * 4" }]), []);
  assert.deepEqual(template([{ cron: "58 23 * * 6" }, { cron: "1 0 * * 0" }]), close("j0", "j1"));
  assert.deepEqual(template([{ cron: "58 23 31 * *" }, { cron: "1 0 1 * *" }]), close("j0", "j1"));
  assert.deepEqual(template([{ cron: "58 23 10 * *" }, { cron: "1 0 20 * *" }]), []);
  // A job added paused runs nothing, and is not in the way. It still counts as one of the ten.
  assert.deepEqual(template([{ cron: "0 8 * * *" }, { cron: "0 8 * * *", enabled: false as never }]), []);
  assert.deepEqual(template([...Array.from({ length: 10 }, (_, i) => ({ cron: `0 ${i + 1} * * *` })), { cron: "0 20 * * *", enabled: false as never }]), ["the template schedules 11 jobs, and a template may schedule 10"]);
  // Time zones: the same clock time elsewhere is another moment, and another clock time can be the same one.
  assert.deepEqual(template([{ cron: "0 8 * * *", timeZone: "Europe/Rome" }, { cron: "1 8 * * *", timeZone: "America/New_York" }]), []);
  assert.deepEqual(template([{ cron: "0 14 * * *", timeZone: "Europe/Rome" }, { cron: "1 8 * * *", timeZone: "America/New_York" }]), close("j0", "j1"));
  assert.deepEqual(template([{ cron: "0 9 * * *", timeZone: "Europe/Rome" }, { cron: "2 8 * * *", timeZone: "Europe/London" }]), close("j0", "j1"));
  // The agent's own zone against a named one is not compared: it is not known here.
  assert.deepEqual(template([{ cron: "0 8 * * *" }, { cron: "0 8 * * *", timeZone: "Europe/Rome" }]), []);
  // Interval jobs have no time of day: for them only the rate of all the jobs together counts.
  assert.deepEqual(template([{ every: "1h" }, { every: "1h" }]), []);
  assert.deepEqual(template([{ every: "30m" }, { every: "2h" }]), []);
  assert.deepEqual(template([{ every: "45m" }, { every: "1h" }]), []);
  assert.deepEqual(template([{ every: "1h" }, { cron: "0 * * * *" }]), []);
  assert.deepEqual(template([{ every: "10m" }, { every: "10m" }, { every: "30m" }]), ["the template's 3 jobs together run more often than once every 5 minutes. Space them out, or schedule fewer"]);
});

test("one job under a name and one server under a name, however the name is written", () => {
  const two = (a: object, b: object): string[] => {
    try {
      parseTemplate({ name: "t", steps: [{ id: "a", ...a }, { id: "b", ...b }] });
      return [];
    } catch (error) {
      if (!(error instanceof TemplateError)) throw error;
      return error.problems;
    }
  };
  const job = (name: string, hour = 8) => ({ "openclaw.schedule": { name, cron: `0 ${hour} * * *`, message: "Hello" } });
  assert.deepEqual(two(job("Daily report"), job("daily-report", 9)), ['step "b": another step schedules a job of this name (step "a")']);
  assert.deepEqual(two(job("Daily report"), job("Weekly report", 9)), []);
  const server = (name: string) => ({ "openclaw.mcp": { name, url: "https://mcp.example.com/mcp" } });
  assert.deepEqual(two(server("docs"), server("docs")), ['step "b": another step adds an MCP server of this name (step "a")']);
});

test("cc-ensure takes both kinds by their short names; the summary carries them in full", () => {
  assert.deepEqual(fieldsFrom(["name=brief", "cron=0 8 * * *", "message=42"]), { name: "brief", cron: "0 8 * * *", message: "42" });
  assert.deepEqual(fieldsFrom(["name=docs", "url=https://mcp.example.com/mcp", "headers.Authorization=Bearer ${T}", "timeout=20"]), { name: "docs", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${T}" }, timeout: 20 });
  // A part a capture left to fill in: a draft may have it, a template cannot, and it is never put on an agent.
  const unfinished = [{ path: "template.yaml", executable: false, content: "name: t\nsteps:\n  - id: s\n    openclaw.mcp: { name: m, command: npx, args: [\"-y\", FILL_IN] }\n  - id: u\n    openclaw.mcp: { name: u, url: \"https://mcp.example.com/FILL_IN\" }\n" }];
  assert.equal(loadBundle(unfinished, { draft: true }).steps.length, 2);
  assert.throws(() => loadBundle(unfinished), (e) => e instanceof TemplateError && e.problems.join("|") === 'template: step "s": "args" still has FILL_IN in it. Write the argument in its place|template: step "u": "url" still has FILL_IN in it. Write the rest of the address in its place');
  const root = folder({ "t/template.yaml": `name: t\nsteps:\n  - id: brief\n    ${BRIEF}\n  - id: docs\n${DOCS.replace(/^/gm, "    ")}\n` });
  const summary = templateSummary("t", loadTemplate(join(root, "t")));
  assert.deepEqual(summary.steps[0]?.schedule, { name: "morning-brief", cron: "0 8 * * *", every: null, timeZone: null, message: "Morning brief: today, in short.", deliver: "announce", enabled: true });
  assert.deepEqual(summary.steps[1]?.mcp, { name: "docs", url: "https://mcp.example.com/mcp", transport: "streamable-http", headers: { Authorization: "Bearer ${DOCS_TOKEN}" }, command: null, args: [], env: {}, tools: { include: ["search_*"] }, enabled: true });
});

test("openclaw.mcp managed: the organization's server by name, given by the firewall, and nothing written here", async () => {
  const run = async (openclaw: ReturnType<typeof fakeOpenclaw>, granted: boolean, mode: "run" | "check" = "run") => {
    const root = folder({ "t/template.yaml": "name: t\nsteps:\n  - id: s\n    openclaw.mcp: { name: linear, managed: true }\n" });
    const settings = fakeSettings({}, { granted });
    const { options } = testRun(root, openclaw, settings);
    const report = await runTemplate(loadTemplate(join(root, "t")), { ...options, mode });
    return { result: report.steps[0]!, settings };
  };
  const openclaw = fakeOpenclaw();
  const checked = await run(openclaw, true, "check");
  assert.equal(checked.result.status, "would-change");
  assert.match(checked.result.message, /organization's MCP server linear would be given/);

  // No consent on the firewall: the step fails with the firewall's words, and nothing is written.
  const refused = await run(openclaw, false);
  assert.equal(refused.result.status, "failed");
  assert.match(refused.result.message, /wants a code/);
  assert.equal(openclaw.writes().length, 0);

  const given = await run(openclaw, true);
  assert.deepEqual(given.settings.given, ["linear"]);
  assert.equal(openclaw.writes().length, 0, "the agent's own vm-agent writes the entry when the firewall pushes it");

  // Once the firewall's entry is there, the step holds.
  openclaw.mcp.linear = { url: "http://10.0.0.2:3940/servers/linear/mcp", transport: "streamable-http" };
  const holds = await run(openclaw, true, "check");
  assert.equal(holds.result.status, "ok");
  // An entry at another host that looks like the gate is not the firewall's.
  openclaw.mcp.linear = { url: "http://203.0.113.5:3940/servers/linear/mcp", transport: "streamable-http" };
  assert.equal((await run(openclaw, true, "check")).result.status, "would-change");
  // Someone's own server of that name is not the organization's.
  openclaw.mcp.linear = { url: "https://mcp.linear.app/mcp" };
  assert.equal((await run(openclaw, true, "check")).result.status, "would-change");
});

test("openclaw.mcp managed: only the name; nothing else a server has", () => {
  assert.deepEqual(problems({ "openclaw.mcp": { name: "linear", managed: true } }), []);
  assert.ok(problems({ "openclaw.mcp": { name: "linear", managed: true, url: "https://mcp.linear.app/mcp" } }).some((p) => /managed: true takes only the server's name/.test(p)));
  assert.ok(problems({ "openclaw.mcp": { name: "Linear_Prod", managed: true } }).some((p) => /organization's MCP servers/.test(p)));
  assert.ok(problems({ "openclaw.mcp": { name: "linear", managed: true, enabled: false } }).length > 0);
  const root = folder({ "t/template.yaml": "name: t\nsteps:\n  - id: s\n    openclaw.mcp: { name: linear, managed: true }\n" });
  const summary = templateSummary("t", loadTemplate(join(root, "t")));
  assert.equal(summary.steps[0]?.mcp?.managed, true);
});
