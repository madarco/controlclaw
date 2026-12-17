import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { observeAgent, observeSkill } from "./capture.js";
import { main as runbook } from "./cli-runbook.js";
import type { Exec } from "./kinds/types.js";
import { fakeOpenclaw, folder } from "./testing.js";

/**
 * Save as template, on the agent: what is read and reported. Nothing here is a control: the
 * console checks every fact again (apps/saas template-capture tests). These tests are about what an
 * honest agent reads and, above all, what it never reads.
 */

/** The fake OpenClaw, plus the two lists it does not know (`skills list`, `cron list`). */
function openclaw(state: Parameters<typeof fakeOpenclaw>[0], lists: { skills?: unknown; cron?: unknown } = {}) {
  const fake = fakeOpenclaw(state);
  const exec: Exec = async (file, args, options) => {
    if (file === "openclaw" && args[0] === "skills" && args[1] === "list") return lists.skills === undefined ? { code: 2, stdout: "", stderr: "unknown" } : { code: 0, stdout: JSON.stringify(lists.skills), stderr: "" };
    if (file === "openclaw" && args[0] === "cron" && args[1] === "list") return lists.cron === undefined ? { code: 2, stdout: "", stderr: "unknown" } : { code: 0, stdout: JSON.stringify(lists.cron), stderr: "" };
    return fake.exec(file, args, options);
  };
  return { ...fake, exec };
}
const box = (root: string, oc: { exec: Exec }) => ({ home: join(root, "home"), workspace: join(root, "home/.openclaw/workspace"), exec: oc.exec, openclaw: "openclaw", env: {} });
const W = "home/.openclaw/workspace";

test("what is read: three instruction files, the workspace's skills, which plugins someone installed, and the settings on the list", async () => {
  const root = folder({
    [`${W}/SOUL.md`]: "I am Atlas.\n",
    [`${W}/AGENTS.md`]: "How I work.\n",
    [`${W}/HEARTBEAT.md`]: "Every hour: check the queue.\n",
    [`${W}/USER.md`]: "Anna, born 1980.\n",
    [`${W}/MEMORY.md`]: "Anna's dog is called Rex.\n",
    [`${W}/IDENTITY.md`]: "Name: Atlas. Emoji: fox.\n",
    [`${W}/TOOLS.md`]: "The NAS is at 10.1.2.3, user anna.\n",
    [`${W}/memory/2026-10-01.md`]: "private\n",
    [`${W}/notes.txt`]: "not instructions\n",
    [`${W}/skills/crm/SKILL.md`]: "# CRM\nUse the crm tool.\n",
    [`${W}/skills/crm/scripts/lookup.sh`]: "#!/bin/bash\ncrm lookup \"$1\"\n",
  });
  const oc = openclaw(
    {
      config: {
        agents: { defaults: { thinkingDefault: "medium", model: { primary: "controlclaw/x" } } },
        tools: { profile: "full", allow: ["*"], alsoAllow: ["exec"], deny: ["browser"] },
        gateway: { auth: { token: "abc123def456ghi789" } },
        plugins: { entries: { crm: { config: { region: "eu", apiKey: "k7Qm2xLp9Zt4k7Qm", account: "+15551234567" } } } },
      },
      mcp: {
        "controlclaw-console": { url: "http://10.0.0.2:3940/mcp" },
        hubspot: { url: "https://mcp.hubspot.example/mcp?key=q9w8e7r6t5y4", transport: "streamable-http", headers: { Authorization: "Bearer hs-live-4f6a8b0c2d4e6f8a", "X-Portal": "${HUBSPOT_PORTAL}", "X-Own": "${OPENCLAW_GATEWAY_TOKEN}" }, toolFilter: { include: ["search_*"] }, sslVerify: false },
        memory: { command: "/home/anna/bin/npx", args: ["-y", "memory-mcp", "--token", "tok-live-9f8a7b6c5d4e", "--api-key=k7Qm2xLp9Zt4k7Qm", "--region", "eu", "-p", "hunter2secretpw", "-phunter2secretpw", "-xk7Qm2xLp9Zt4"], env: { MEMORY_FILE_PATH: "/srv/private/anna.json", CRM_TOKEN: "${CRM_TOKEN}", NODE_EXTRA_CA_CERTS: "/usr/local/share/ca-certificates/controlclaw-mitm.crt" }, enabled: false },
        // The key is a part of the address, or of an address given as an argument.
        zapier: { url: "https://mcp.zapier.com/api/mcp/s/a8Fk2LmQ9xZr4TnV7bYc1WdE6gHj3KpS5uNi0oPqRsTuVwXy/mcp" },
        remote: { command: "npx", args: ["-y", "mcp-remote", "https://mcp.zapier.com/api/mcp/s/a8Fk2LmQ9xZr4TnV7bYc1WdE6gHj3KpS5uNi0oPqRsTuVwXy/mcp"] },
        bare: { url: "https://mcp.plain.example/" },
        // A command written as one text with its arguments: only its first word is the command's name.
        oneline: { command: "/opt/tools/mytool -p s3cretvalue99 --mode fast", args: ["serve"] },
        // A host of words with digits is a host, not a key.
        regional: { url: "https://api2.server1.region3.example.com/mcp" },
        keyhost: { url: "https://a8Fk2LmQ9xZr4TnV7bYc1WdE6gHj3KpS.example.com/mcp" },
        linear: { url: "https://mcp.linear.example/mcp", auth: "oauth" },
      },
      plugins: [
        { id: "telegram", enabled: true, origin: "bundled" } as never,
        { id: "duckduckgo", enabled: true, origin: "global", trust: { installSource: "npm", installSpec: "@openclaw/duckduckgo-plugin@2026.9.5" } } as never,
        { id: "cc-meeting-guard", enabled: true, origin: "config" } as never,
        { id: "crm", enabled: true, origin: "global", trust: { installSource: "npm", installSpec: "@acme/openclaw-crm@1.4.0" } } as never,
        { id: "odd", enabled: true, origin: "global", trust: {} } as never,
      ],
    },
    { skills: { skills: [{ name: "agentmail", source: "openclaw-managed" }, { name: "invoices", source: "openclaw-managed" }, { name: "crm", source: "workspace" }] }, cron: { jobs: [
      { id: "h", name: "heartbeat-main", declarationKey: "heartbeat:main", payload: { kind: "heartbeat" } },
      { id: "d", name: "Memory Dreaming Promotion", declarationKey: "memory-core:memory-dreaming-promotion", schedule: { kind: "cron", expr: "0 3 * * *" }, sessionTarget: "isolated", payload: { kind: "agentTurn", message: "dream" }, delivery: { mode: "none" } },
      { id: "p", name: "plugin job", declarationKey: "some-plugin:job", schedule: { kind: "cron", expr: "0 4 * * *" }, sessionTarget: "isolated", payload: { kind: "agentTurn", message: "plugin" }, delivery: { mode: "none" } },
      { id: "j1", name: "Weekly report", enabled: false, schedule: { kind: "cron", expr: "0 9 * * 1", tz: "Europe/Rome" }, sessionTarget: "isolated", payload: { kind: "agentTurn", message: "Write the weekly report.", toolsAllow: ["*"] }, delivery: { mode: "announce", channel: "last" } },
      { id: "j2", name: "inbox", declarationKey: "controlclaw:schedule:inbox", schedule: { kind: "every", everyMs: 1_800_000, anchorMs: 5 }, sessionTarget: "isolated", payload: { kind: "agentTurn", message: "Look at the inbox." }, delivery: { mode: "none" } },
      { id: "j3", name: "backup", schedule: { kind: "every", everyMs: 86_400_000 }, payload: { kind: "command", argv: ["sh", "-lc", "tar czf /tmp/b.tgz ."] }, delivery: { mode: "none" } },
      { id: "j4", name: "ping anna", schedule: { kind: "cron", expr: "0 9 * * *" }, sessionTarget: "current", sessionKey: "agent:main:main", payload: { kind: "agentTurn", message: "Say hello." }, delivery: { mode: "announce", channel: "telegram", to: "99887766" } },
      { id: "j5", name: "hook", schedule: { kind: "cron", expr: "0 9 * * *" }, sessionTarget: "isolated", payload: { kind: "agentTurn", message: "Post it." }, delivery: { mode: "webhook", to: "https://hooks.example/abc" } },
      { id: "j7", name: "group digest", schedule: { kind: "cron", expr: "0 9 * * *" }, sessionTarget: "current", sessionKey: "agent:main:telegram:group:-100123", payload: { kind: "agentTurn", message: "Digest." }, delivery: { mode: "announce", channel: "telegram", to: "-100123" } },
      { id: "j8", name: "with a key", schedule: { kind: "cron", expr: "0 9 * * *" }, sessionTarget: "isolated", payload: { kind: "agentTurn", message: "Post the digest.\nUse the token ghp_0123456789abcdefghijklmnopqrstuvwxyzAB for GitHub." }, delivery: { mode: "none" } },
      { id: "j9", name: "a8Fk2LmQ9xZr4TnV7bYc1WdE6gHj3KpS", schedule: { kind: "cron", expr: "0 9 * * *" }, sessionTarget: "isolated", payload: { kind: "agentTurn", message: "Named like a key." }, delivery: { mode: "none" } },
      { id: "j6", name: "once", schedule: { kind: "at", at: "2026-11-01T09:00:00Z" }, sessionTarget: "isolated", payload: { kind: "agentTurn", message: "One time." }, delivery: { mode: "none" } },
    ] } },
  );
  const got = await observeAgent(box(root, oc));
  assert.deepEqual(got.files.map((f) => [f.path, f.content.slice(0, 12)]), [["SOUL.md", "I am Atlas.\n"], ["AGENTS.md", "How I work.\n"], ["HEARTBEAT.md", "Every hour: "], ["skills/crm/SKILL.md", "# CRM\nUse th"], ["skills/crm/scripts/lookup.sh", "#!/bin/bash\n"]]);
  assert.deepEqual(got.plugins, [{ id: "crm", package: "@acme/openclaw-crm@1.4.0", enabled: true }]);
  // Only settings that cannot widen what an agent may do: not the tool profile, not what it is allowed.
  assert.deepEqual(got.config, [{ path: "agents.defaults.thinkingDefault", value: "medium" }, { path: "tools.deny", value: ["browser"] }]);
  assert.deepEqual(got.leftOut, [
    "What the agent remembers, what it knows about its person, its identity and its notes on local tools (MEMORY.md, the memory folder, USER.md, IDENTITY.md, TOOLS.md) are never read.",
    'The settings of the plugin "crm" are not read. Set them on the agent the template is applied to.',
    'The plugin "odd" was left out: where it was installed from could not be read.',
    'These settings of the MCP server "hubspot" were not read: sslVerify.',
    'The MCP server "keyhost" was not captured: its address has a key or a password in it.',
    'The MCP server "linear" signs in with OAuth and was not captured: someone has to sign in again on the agent the template is applied to.',
    'The skill "invoices" is installed outside the workspace and is not read. Install it again on the agent the template is applied to, or add a script step that does.',
    'The scheduled job "plugin job" was not captured: a plugin or another program made it and keeps it, not a person or a template.',
    'The scheduled job "backup" was not captured: it runs a command or a script, or is not a message to the agent. Schedule it again on the new agent, or add a script step that does.',
    'The scheduled job "ping anna" sends its answer to one chat of this agent. That chat was not read: on an agent made from the template the answer goes to that agent\'s own conversation.',
    'The scheduled job "hook" was not captured: it sends its answer to a web address. Schedule it again on the new agent, or add a script step that does.',
    'The scheduled job "group digest" was not captured: it belongs to one conversation, which another agent does not have. Schedule it again on the new agent, or add a script step that does.',
    'The scheduled job "with a key" was not captured: its message has something that looks like a key. Schedule it again on the new agent, or add a script step that does.',
    "A scheduled job was not captured: its name looks like a key.",
    'The scheduled job "once" was not captured: it runs once, on an event, or at a time a template cannot say. Schedule it again on the new agent, or add a script step that does.',
  ]);
  // Jobs that are a message on a schedule, and not OpenClaw's own or another program's.
  assert.deepEqual(got.schedules, [
    { name: "Weekly report", cron: "0 9 * * 1", every: null, timeZone: "Europe/Rome", message: "Write the weekly report.", deliver: "announce", enabled: false },
    { name: "inbox", cron: null, every: "30m", timeZone: null, message: "Look at the inbox.", deliver: "none", enabled: true },
    { name: "ping anna", cron: "0 9 * * *", every: null, timeZone: "UTC", message: "Say hello.", deliver: "announce", enabled: true },
  ]);
  // Servers: the name, the scheme and host or the command's name, and names. Never the rest of an
  // address, never the value of an argument, a header or an env entry (but a reference to a secret).
  assert.deepEqual(got.mcpServers, [
    { name: "bare", url: "https://mcp.plain.example", rest: false, transport: null, command: null, args: [], headers: {}, env: {}, tools: null, enabled: true },
    { name: "hubspot", url: "https://mcp.hubspot.example", rest: true, transport: "streamable-http", command: null, args: [], headers: { Authorization: null, "X-Portal": "${HUBSPOT_PORTAL}", "X-Own": null }, env: {}, tools: { include: ["search_*"] }, enabled: true },
    { name: "memory", url: null, rest: false, transport: null, command: "npx", args: ["-y", "FILL_IN", "--token", "FILL_IN", "--api-key=FILL_IN", "--region", "FILL_IN", "-p", "FILL_IN", "FILL_IN", "FILL_IN"], headers: {}, env: { MEMORY_FILE_PATH: null, CRM_TOKEN: "${CRM_TOKEN}" }, tools: null, enabled: false },
    { name: "oneline", url: null, rest: false, transport: null, command: "mytool", args: ["-p", "FILL_IN", "--mode", "FILL_IN", "FILL_IN"], headers: {}, env: {}, tools: null, enabled: true },
    { name: "regional", url: "https://api2.server1.region3.example.com", rest: true, transport: null, command: null, args: [], headers: {}, env: {}, tools: null, enabled: true },
    { name: "remote", url: null, rest: false, transport: null, command: "npx", args: ["-y", "FILL_IN", "FILL_IN"], headers: {}, env: {}, tools: null, enabled: true },
    { name: "zapier", url: "https://mcp.zapier.com", rest: true, transport: null, command: null, args: [], headers: {}, env: {}, tools: null, enabled: true },
  ]);
  // Nothing private, no credential, no plugin setting and nothing of ControlClaw's own setup is anywhere in it.
  const all = JSON.stringify(got);
  for (const never of ["Rex", "born 1980", "private", "fox", "10.1.2.3", "abc123def456ghi789", "k7Qm2xLp9Zt4k7Qm", "+15551234567", "controlclaw/x", "10.0.0.2", "duckduckgo", "telegram", "hs-live-4f6a8b0c2d4e6f8a", "tok-live-9f8a7b6c5d4e", "k7Qm2xLp9Zt4k7Qm", "hunter2secretpw", "xk7Qm2xLp9Zt4", "s3cretvalue99", "/opt/tools", "ghp_0123456789", "Named like a key", "a8Fk2LmQ9xZr4TnV7bYc1WdE6gHj3KpS", "/api/mcp/s/", "memory-mcp", "mcp-remote", "/home/anna", "OPENCLAW_GATEWAY_TOKEN", "q9w8e7r6t5y4", "/srv/private/anna.json", "tar czf", "99887766", "-100123", "hooks.example", "linear.example", "dream", "not instructions"]) assert.ok(!all.includes(never), never);
});

test("links are never followed: an instruction file, a skill folder or a file in a skill that points elsewhere is not read", async () => {
  const root = folder({ [`${W}/AGENTS.md`]: "ok\n", [`${W}/USER.md`]: "Anna, born 1980.\n", [`${W}/memory/day.md`]: "private diary\n", [`${W}/skills/real/SKILL.md`]: "real\n", "home/.openclaw/openclaw.json": '{"gateway":{"auth":{"token":"abc123def456ghi789"}}}' });
  const ws = join(root, W);
  symlinkSync(join(ws, "USER.md"), join(ws, "SOUL.md"));
  symlinkSync(join(ws, "memory"), join(ws, "skills/diary"));
  symlinkSync(join(root, "home/.openclaw"), join(ws, "skills/config"));
  symlinkSync(join(root, "home/.openclaw/openclaw.json"), join(ws, "skills/real/config.json"));
  mkdirSync(join(ws, "skills/real/sub"));
  symlinkSync(join(ws, "memory"), join(ws, "skills/real/sub/mem"));
  const got = await observeAgent(box(root, openclaw({})));
  assert.deepEqual(got.files.map((f) => f.path), ["AGENTS.md", "skills/real/SKILL.md"]);
  const all = JSON.stringify(got.files);
  for (const never of ["born 1980", "private diary", "abc123def456ghi789"]) assert.ok(!all.includes(never), never);
  assert.ok(got.leftOut.includes("SOUL.md was left out: it is a link or a folder, not a file."));
  assert.ok(got.leftOut.includes('The skill "diary" was left out: it is a link to somewhere else.'));
});

test("a file that is not text or is too large, and a skill with too many files, are left out and named; a long list is counted", async () => {
  const many = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`${W}/skills/big/f${i}.md`, "x\n"]));
  const lots = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`${W}/skills/s${String(i).padStart(2, "0")}/bin`, "a\0b"]));
  const root = folder({ [`${W}/SOUL.md`]: "bin\0ary", [`${W}/AGENTS.md`]: "ok\n", [`${W}/HEARTBEAT.md`]: "x".repeat(65 * 1024), ...many, ...lots });
  const got = await observeAgent(box(root, openclaw({})));
  assert.deepEqual(got.files.map((f) => f.path), ["AGENTS.md"]);
  assert.deepEqual(got.leftOut.slice(0, 3), ["SOUL.md was left out: it is not a text file.", "HEARTBEAT.md was left out: it is larger than 64 KB.", 'The skill "big" was left out: it has more than 12 files.']);
  assert.equal(got.leftOut.length, 41);
  assert.match(got.leftOut.at(-1) ?? "", /^\d+ more things were left out for the same kinds of reasons\.$/);
});

test("cc-runbook capture prints the facts as JSON and takes no folder", async () => {
  const root = folder({ [`${W}/SOUL.md`]: "I am Atlas.\n" });
  const before = { ...process.env };
  Object.assign(process.env, { HOME: join(root, "home"), CC_RUNBOOK_STATE: join(root, "state"), KEYS_DIR: join(root, "none"), OPENCLAW_BIN: "/no/such/openclaw" });
  delete process.env.CC_WORKSPACE;
  try {
    const out: string[] = [];
    assert.equal(await runbook(["capture"], (l) => out.push(l)), 0);
    const got = JSON.parse(out.join("\n")) as { files: Array<{ path: string }>; plugins: unknown[]; config: unknown[]; leftOut: string[]; steps?: unknown };
    assert.deepEqual([got.files.map((f) => f.path), got.plugins, got.config, got.steps], [["SOUL.md"], [], [], undefined]);
    assert.deepEqual(got.leftOut, ["The plugins could not be listed, so none was read.", "The MCP servers could not be read, so none was captured.", "The scheduled jobs could not be read, so none was captured."]);
    assert.equal(await runbook(["capture", "extra"], () => undefined, () => undefined), 64);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
  }
});

test("one skill of the agent's own: its files and nothing else of the agent; no name reaches outside the skills folder, no link is followed", () => {
  const root = folder({
    [`${W}/AGENTS.md`]: "the agent's instructions\n",
    [`${W}/USER.md`]: "Anna, born 1980.\n",
    [`${W}/memory/day.md`]: "private diary\n",
    [`${W}/skills/invoice-follow-up/SKILL.md`]: "---\nname: invoice-follow-up\ndescription: Chases invoices.\n---\n\nAsk politely.\n",
    [`${W}/skills/invoice-follow-up/scripts/remind.sh`]: "#!/bin/sh\necho remind\n",
    [`${W}/skills/other/SKILL.md`]: "another skill\n",
    [`${W}/skills/invoice-follow-up/.env`]: "REGION=eu\n",
    [`${W}/skills/invoice-follow-up/.git/config`]: "[core]\n",
    "home/.openclaw/openclaw.json": '{"gateway":{"auth":{"token":"abc123def456ghi789"}}}',
  });
  const ws = join(root, W);
  symlinkSync(join(root, "home/.openclaw/openclaw.json"), join(ws, "skills/invoice-follow-up/config.json"));
  symlinkSync(join(ws, "memory"), join(ws, "skills/diary"));
  const b = { workspace: ws };
  const got = observeSkill(b, "invoice-follow-up");
  assert.deepEqual([got.found, got.files.map((f) => f.path)], [true, ["skills/invoice-follow-up/SKILL.md", "skills/invoice-follow-up/scripts/remind.sh"]]);
  const all = JSON.stringify(got);
  for (const never of ["born 1980", "private diary", "abc123def456ghi789", "the agent's instructions", "another skill", "REGION=eu", "[core]"]) assert.ok(!all.includes(never), never);
  // Dot-files and dot-folders are not part of a skill: not read, not counted towards its limit, and said.
  assert.ok(got.leftOut.includes("Files and folders whose name starts with a dot were left out."));
  // A skill folder that is a link, and names that are not a skill's name: nothing is read.
  assert.deepEqual([observeSkill(b, "diary").found, observeSkill(b, "diary").files.length, observeSkill(b, "diary").leftOut], [false, 0, ['The skill "diary" was not read: it is a link to somewhere else.']]);
  for (const name of ["../memory", "..", ".", "", "skills/other", "a/b", "Invoice", "x".repeat(65), "__proto__", "nope"]) assert.deepEqual([observeSkill(b, name).found, observeSkill(b, name).files], [false, []], name);
});

test("cc-runbook capture --skill prints that one skill as JSON", async () => {
  const lines: string[] = [];
  const code = await runbook(["capture", "--skill", "../memory"], (line) => lines.push(line), () => undefined);
  // Run as this test's user against no agent: the name alone is refused, and nothing is read.
  if (code === 0) assert.deepEqual(JSON.parse(lines.join("")), { found: false, files: [], leftOut: [] });
});
