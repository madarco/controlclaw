import assert from "node:assert/strict";
import { existsSync, lstatSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadTemplate } from "./load.js";
import { publicReport, runTemplate } from "./runner.js";
import { makeSettingsClient } from "./settings-client.js";
import { differences, StepFailure } from "./kinds/types.js";
import { parseTemplate, pluginId } from "./schema.js";
import { skillHash, writeSkillRecord } from "./skill-folder.js";
import { SKILL_LIMITS } from "./skill-names.js";
import { fakeOpenclaw, fakeSettings, folder, testRun } from "./testing.js";

/** Runs a one-step template and returns the step's result. */
async function step(yaml: string, files: Record<string, string>, openclaw = fakeOpenclaw(), mode: "run" | "check" = "run", settings = fakeSettings()) {
  const root = folder({ "t/template.yaml": `name: t\nsteps:\n  - id: s\n${yaml.replace(/^/gm, "    ")}`, ...Object.fromEntries(Object.entries(files).map(([k, v]) => [k.startsWith("home/") ? k : `t/${k}`, v])) });
  const { options } = testRun(root, openclaw, settings);
  const report = await runTemplate(loadTemplate(join(root, "t")), { ...options, mode });
  const result = report.steps[0];
  assert.ok(result);
  return { result, root, openclaw, home: join(root, "home") };
}

test("differences compares only the fields a step names", () => {
  assert.deepEqual(differences({ a: 1, b: { c: [1, 2] } }, { a: 1, b: { c: [1, 2], kept: true }, other: 1 }), []);
  assert.deepEqual(differences({ a: 2, b: { c: [1] } }, { a: 1, b: { c: [1, 2] } }), ["a is 1, wanted 2", "b.c is [1,2], wanted [1]"]);
  assert.deepEqual(differences("medium", undefined, "x.y"), ["x.y is not set, wanted \"medium\""]);
});

test("file: written when missing or different, left alone when the same", async () => {
  const spec = "file: { path: notes/SOUL.md, from: files/SOUL.md, mode: '600' }";
  const first = await step(spec, { "files/SOUL.md": "soul" });
  assert.equal(first.result.status, "changed");
  const target = join(first.home, "workspace/notes/SOUL.md");
  assert.equal(readFileSync(target, "utf8"), "soul");
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.equal((await step(spec, { "files/SOUL.md": "soul", "home/workspace/notes/SOUL.md": "old" })).result.status, "changed");
  assert.equal((await step("file: { path: SOUL.md, from: files/SOUL.md }", { "files/SOUL.md": "soul", "home/workspace/SOUL.md": "soul" })).result.status, "ok");
});

test("file: ifMissing never overwrites what the agent wrote", async () => {
  const { result, home } = await step("file: { path: SOUL.md, from: files/SOUL.md, ifMissing: true }", { "files/SOUL.md": "new", "home/workspace/SOUL.md": "the agent's own" });
  assert.equal(result.status, "ok");
  assert.equal(readFileSync(join(home, "workspace/SOUL.md"), "utf8"), "the agent's own");
});

test("file: --check changes nothing", async () => {
  const { result, home } = await step("file: { path: SOUL.md, from: files/SOUL.md }", { "files/SOUL.md": "soul" }, fakeOpenclaw(), "check");
  assert.deepEqual([result.status, result.message], ["would-change", "SOUL.md is missing"]);
  assert.equal(existsSync(join(home, "workspace/SOUL.md")), false);
});

test("line: corrects the line that matches, adds it when there is none, keeps the rest", async () => {
  const spec = "line: { file: tmux.conf, match: '^set -g mouse', line: 'set -g mouse on' }";
  const corrected = await step(spec, { "home/workspace/tmux.conf": "set -g status off\nset -g mouse off\nbind r source\n" });
  assert.equal(corrected.result.status, "changed");
  assert.equal(readFileSync(join(corrected.home, "workspace/tmux.conf"), "utf8"), "set -g status off\nset -g mouse on\nbind r source\n");
  const added = await step(spec, { "home/workspace/tmux.conf": "set -g status off" });
  assert.equal(readFileSync(join(added.home, "workspace/tmux.conf"), "utf8"), "set -g status off\nset -g mouse on\n");
  const created = await step(spec, {});
  assert.equal(readFileSync(join(created.home, "workspace/tmux.conf"), "utf8"), "set -g mouse on\n");
  const same = await step(spec, { "home/workspace/tmux.conf": "set -g mouse on\n" });
  assert.deepEqual([same.result.status, same.result.message], ["ok", "tmux.conf has the line"]);
});

test("line: a file that is a link stays a link", async () => {
  const root = folder({ "t/template.yaml": "name: t\nsteps:\n  - id: s\n    line: { file: editorrc, match: '^export EDITOR=', line: 'export EDITOR=nano' }", "home/workspace/dotfiles/profile": "export EDITOR=vi\n" });
  symlinkSync(join(root, "home/workspace/dotfiles/profile"), join(root, "home/workspace/editorrc"));
  const { options } = testRun(root, fakeOpenclaw());
  assert.equal((await runTemplate(loadTemplate(join(root, "t")), { ...options, mode: "run" })).steps[0]?.status, "changed");
  assert.equal(lstatSync(join(root, "home/workspace/editorrc")).isSymbolicLink(), true);
  assert.equal(readFileSync(join(root, "home/workspace/dotfiles/profile"), "utf8"), "export EDITOR=nano\n");
});

test("run: a script that outlives its timeout is stopped with everything it started", async () => {
  const started = Date.now();
  const { result } = await step("run: { apply: a.sh, verify: v.sh, timeout: 1 }", { "a.sh": "sleep 20 & wait", "v.sh": "exit 1" });
  assert.deepEqual([result.status, result.message], ["failed", "a.sh failed: timed out after 1 s"]);
  assert.ok(Date.now() - started < 5000);
});

test("run: verify decides; apply runs only when verify does not pass", async () => {
  const files = { "scripts/apply.sh": 'echo installing; touch "$HOME/installed"', "scripts/verify.sh": 'test -f "$HOME/installed"' };
  const spec = "run: { apply: scripts/apply.sh, verify: scripts/verify.sh }";
  const root = folder({ "t/template.yaml": `name: t\nsteps:\n  - id: s\n    ${spec}`, "t/scripts/apply.sh": files["scripts/apply.sh"], "t/scripts/verify.sh": files["scripts/verify.sh"], "home/x": "" });
  const { options } = testRun(root, fakeOpenclaw());
  options.context.env = { HOME: join(root, "home") };
  const template = loadTemplate(join(root, "t"));
  const first = await runTemplate(template, { ...options, mode: "run" });
  assert.deepEqual([first.steps[0]?.status, first.steps[0]?.log], ["changed", ["installing"]]);
  writeFileSync(join(root, "t/scripts/apply.sh"), "exit 9");
  assert.equal((await runTemplate(template, { ...options, mode: "run" })).steps[0]?.status, "ok");
});

test("run: a failing apply is reported with its last line", async () => {
  const { result } = await step("run: { apply: a.sh, verify: v.sh }", { "a.sh": "echo step one\necho 'hubspot: no token' >&2\nexit 3", "v.sh": "exit 1" });
  assert.deepEqual([result.status, result.message], ["failed", "a.sh failed: hubspot: no token"]);
  assert.deepEqual(result.log, ["step one", "hubspot: no token"]);
});

test("run: an apply that passes while verify still fails is a failure", async () => {
  const { result } = await step("run: { apply: a.sh, verify: v.sh }", { "a.sh": "true", "v.sh": "echo not there; exit 1" });
  assert.deepEqual([result.status, result.message], ["failed", "applied, but it still does not hold: v.sh did not pass: not there"]);
});

test("openclaw.config: set through the CLI, and not written when it already holds", async () => {
  const openclaw = fakeOpenclaw({ config: { agents: { defaults: { timeoutSeconds: 600 } } } });
  const first = await step("openclaw.config: { path: agents.defaults.thinkingDefault, value: medium }", {}, openclaw);
  assert.equal(first.result.status, "changed");
  assert.deepEqual(openclaw.writes(), [["config", "set", "agents.defaults.thinkingDefault", '"medium"', "--strict-json"]]);
  assert.deepEqual(openclaw.config, { agents: { defaults: { timeoutSeconds: 600, thinkingDefault: "medium" } } });
  const again = await step("openclaw.config: { path: agents.defaults.thinkingDefault, value: medium }", {}, openclaw);
  assert.equal(again.result.status, "ok");
  assert.equal(openclaw.writes().length, 1);
});

test("openclaw.config: a group of fields is merged, so what the step does not name stays", async () => {
  const openclaw = fakeOpenclaw({ config: { agents: { defaults: { subagents: { maxConcurrent: 8, archiveAfterMinutes: 60 } } } } });
  const { result } = await step("openclaw.config: { path: agents.defaults.subagents, value: { maxConcurrent: 2 } }", {}, openclaw);
  assert.equal(result.status, "changed");
  assert.deepEqual(openclaw.config, { agents: { defaults: { subagents: { maxConcurrent: 2, archiveAfterMinutes: 60 } } } });
});

test("openclaw.config: a write OpenClaw asks to have repeated is repeated, a few times", async () => {
  const busy = fakeOpenclaw({ busyWrites: 3 });
  const done = await step("openclaw.config: { path: agents.defaults.thinkingDefault, value: medium }", {}, busy);
  assert.equal(done.result.status, "changed");
  assert.equal(busy.writes().length, 4);
  const stuck = await step("openclaw.config: { path: agents.defaults.thinkingDefault, value: low }", {}, fakeOpenclaw({ busyWrites: 99 }));
  assert.equal(stuck.result.status, "failed");
  assert.match(stuck.result.message, /^OpenClaw refused it: The config file changed while this command was writing/);
});

test("openclaw.config: what OpenClaw refuses is reported in its words", async () => {
  const { result } = await step("openclaw.config: { path: agents.defaults.thinking, value: medium }", {}, fakeOpenclaw({ valid: (p) => p !== "agents.defaults.thinking" }));
  assert.deepEqual([result.status, result.message], ["failed", "Unknown config path: agents.defaults.thinking"]);
});

test("openclaw.plugin: installed, turned on and configured; a second run writes nothing", async () => {
  const openclaw = fakeOpenclaw({ packages: { "@openclaw/brave-search": "brave-search" } });
  const spec = 'openclaw.plugin: { package: "@openclaw/brave-search", config: { maxResults: 8 } }';
  const first = await step(spec, {}, openclaw);
  assert.deepEqual([first.result.status, first.result.message], ["changed", "plugin brave-search is installed and on"]);
  assert.deepEqual(openclaw.writes().map((c) => c.slice(0, 3).join(" ")), ["plugins install npm:@openclaw/brave-search", "config patch --stdin"]);
  assert.deepEqual(openclaw.config, { plugins: { entries: { "brave-search": { config: { maxResults: 8 } } } } });
  assert.equal((await step(spec, {}, openclaw)).result.status, "ok");
  assert.equal(openclaw.writes().length, 2);
});

test("openclaw.plugin: a plugin that is there but off is turned on, and its other config is kept", async () => {
  const openclaw = fakeOpenclaw({ plugins: [{ id: "brave", enabled: false }], config: { plugins: { entries: { brave: { config: { region: "eu" } } } } } });
  const check = await step("openclaw.plugin: { id: brave, config: { maxResults: 8 } }", {}, openclaw, "check");
  assert.deepEqual([check.result.status, check.result.message], ["would-change", "plugin brave is turned off, wanted on; config.maxResults is not set, wanted 8"]);
  assert.equal(openclaw.writes().length, 0);
  assert.equal((await step("openclaw.plugin: { id: brave, config: { maxResults: 8 } }", {}, openclaw)).result.status, "changed");
  assert.deepEqual(openclaw.config, { plugins: { entries: { brave: { config: { region: "eu", maxResults: 8 } } } } });
  assert.equal(openclaw.plugins[0]?.enabled, true);
});

test("openclaw.plugin: a failed install, and a package whose plugin has another id", async () => {
  const gone = await step('openclaw.plugin: { package: "@openclaw/nope" }', {}, fakeOpenclaw());
  assert.deepEqual([gone.result.status, gone.result.message], ["failed", "@openclaw/nope could not be installed: npm error 404 Not Found"]);
  const other = await step('openclaw.plugin: { package: "openclaw-plugin-brave" }', {}, fakeOpenclaw({ packages: { "openclaw-plugin-brave": "brave" } }));
  assert.equal(other.result.message, 'openclaw-plugin-brave was installed, but no plugin called openclaw-plugin-brave appeared. Set "id" to the plugin\'s id');
  assert.equal(pluginId({ package: "@openclaw/voice-call@2026.9.7" }), "voice-call");
});

test("controlclaw.setting: read through the console; a change is refused without a confirmed apply", async () => {
  const spec = "controlclaw.setting: { tool: egress_create_rule, values: { matchDomain: api.hubspot.com, effect: allow } }";
  const refused = await step(spec, {}, fakeOpenclaw(), "run", fakeSettings());
  assert.deepEqual([refused.result.status, refused.result.message], ["failed", "this change needs an owner to confirm the apply in the console. Nothing was changed."]);
  const settings = fakeSettings({}, { granted: true });
  assert.equal((await step(spec, {}, fakeOpenclaw(), "run", settings)).result.status, "changed");
  assert.deepEqual(settings.applied, [{ runId: "run-1", stepId: "s", tool: "egress_create_rule" }]);
  assert.deepEqual(settings.finished, ["run-1"]);
  assert.equal((await step(spec, {}, fakeOpenclaw(), "run", settings)).result.status, "ok");
  assert.equal(settings.applied.length, 1);
});

test("the settings client posts a tool call to the firewall's gate and reads either answer shape", async () => {
  const sent: Array<{ url: string; body: { method: string; params: { name: string; arguments: unknown } } }> = [];
  const answer = (text: unknown, isError = false) => ({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(text) }], isError } });
  let next: Response = new Response();
  const client = makeSettingsClient("http://10.0.0.2:3940/mcp", (async (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init.body)) });
    return next;
  }) as unknown as typeof fetch);

  next = Response.json(answer({ holds: false, message: "no rule for api.hubspot.com" }));
  assert.deepEqual(await client.read({ tool: "egress_create_rule", values: { matchDomain: "api.hubspot.com" } }), { holds: false, message: "no rule for api.hubspot.com" });
  assert.deepEqual(sent[0], { url: "http://10.0.0.2:3940/mcp", body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "setting_read", arguments: { tool: "egress_create_rule", values: { matchDomain: "api.hubspot.com" } } } } as never });

  next = new Response(`event: message\ndata: ${JSON.stringify(answer({ holds: true }))}\n\n`, { headers: { "content-type": "text/event-stream" } });
  assert.equal((await client.read({ tool: "x", values: {} })).holds, true);

  next = Response.json(answer({ code: "NO_GRANT", message: "this change needs an owner to confirm the apply in the console. Nothing was changed." }, true));
  await assert.rejects(client.apply({ runId: null, template: "t", stepId: "s", tool: "x", values: {} }), (e) => e instanceof StepFailure && /needs an owner to confirm/.test(e.message));

  // Past the calls a minute, it waits and asks again; it gives up after four tries.
  const waits: number[] = [];
  const answers = [new Response(null, { status: 429 }), Response.json(answer({ code: "TOO_MANY_REQUESTS", message: "Too many calls." }, true)), Response.json(answer({ holds: true }))];
  const patient = makeSettingsClient("http://10.0.0.2:3940/mcp", (async () => answers.shift() ?? new Response(null, { status: 429 })) as unknown as typeof fetch, async (ms) => void waits.push(ms));
  assert.equal((await patient.read({ tool: "x", values: {} })).holds, true);
  assert.deepEqual(waits, [20_000, 20_000]);
  await assert.rejects(patient.read({ tool: "x", values: {} }), /too many calls to ControlClaw/);

  next = new Response(null, { status: 403 });
  await assert.rejects(client.read({ tool: "x", values: {} }), /emergency stop/);
  await assert.rejects(makeSettingsClient(null).read({ tool: "x", values: {} }), /has no firewall/);
});

const SKILL = "---\nname: house-style\ndescription: How we write.\n---\n\nShort sentences.\n";

test("openclaw.skill: installed from the folder with a record, then left alone", async () => {
  const spec = "openclaw.skill: { name: house-style, from: files/skills/house-style }";
  const files = { "files/skills/house-style/SKILL.md": SKILL, "files/skills/house-style/scripts/check.sh": "#!/bin/sh\n" };
  const first = await step(spec, files);
  assert.deepEqual([first.result.status, first.result.message], ["changed", "skill house-style is installed and on, with a file that can be run (scripts/check.sh)"]);
  const dir = join(first.home, ".openclaw/skills/house-style");
  assert.equal(readFileSync(join(dir, "SKILL.md"), "utf8"), SKILL);
  const record = JSON.parse(readFileSync(join(dir, ".controlclaw.json"), "utf8"));
  assert.deepEqual([record.source, record.id, record.version, record.installedHash.length], ["template", "t/house-style", null, 64]);
  assert.deepEqual(first.openclaw.writes().map((c) => c.slice(0, 2).join(" ")), ["skills install"]);

  // The same folder again: OpenClaw's own record and ours do not count as a difference.
  const openclaw = fakeOpenclaw();
  const root = folder({ "t/template.yaml": `name: t\nsteps:\n  - id: s\n    ${spec}\n`, ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`t/${k}`, v])) });
  const { options } = testRun(root, openclaw);
  const template = loadTemplate(join(root, "t"));
  assert.equal((await runTemplate(template, { ...options, mode: "run" })).result, "changed");
  assert.equal((await runTemplate(template, { ...options, mode: "run" })).result, "ok");
  assert.equal(openclaw.writes().length, 1);

  // Changed on the agent: left as it is, and said so. The step holds, so a run does not fail on it.
  const edited = `${SKILL}\nLonger sentences, which the agent found work better.\n`;
  writeFileSync(join(root, "home/.openclaw/skills/house-style/SKILL.md"), edited);
  for (const mode of ["check", "run", "verify"] as const) {
    const report = await runTemplate(template, { ...options, mode });
    assert.deepEqual([report.result, report.steps[0]?.message], ["ok", "skill house-style was changed on this agent, kept as it is (on)"], mode);
  }
  assert.equal(readFileSync(join(root, "home/.openclaw/skills/house-style/SKILL.md"), "utf8"), edited);
  assert.equal(openclaw.writes().length, 1);
  // The console is told so, in one of the fixed messages.
  assert.equal(publicReport(await runTemplate(template, { ...options, mode: "check" })).steps[0]?.message, "kept as it is");

  // Also when the template has a new version by then: the agent's edit still wins.
  writeFileSync(join(root, "t/files/skills/house-style/SKILL.md"), `${SKILL}\nVersion two.\n`);
  assert.equal((await runTemplate(loadTemplate(join(root, "t")), { ...options, mode: "run" })).result, "ok");
  assert.equal(readFileSync(join(root, "home/.openclaw/skills/house-style/SKILL.md"), "utf8"), edited);
});

test("openclaw.skill: a new version in the template replaces an installed skill nobody touched", async () => {
  const openclaw = fakeOpenclaw();
  const root = folder({ "t/template.yaml": "name: t\nsteps:\n  - id: s\n    openclaw.skill: { name: house-style, from: files/skills/house-style }\n", "t/files/skills/house-style/SKILL.md": SKILL, "t/files/skills/house-style/old.md": "old" });
  const { options } = testRun(root, openclaw);
  assert.equal((await runTemplate(loadTemplate(join(root, "t")), { ...options, mode: "run" })).result, "changed");
  writeFileSync(join(root, "t/files/skills/house-style/SKILL.md"), `${SKILL}\nVersion two.\n`);
  const next = loadTemplate(join(root, "t"));
  assert.equal((await runTemplate(next, { ...options, mode: "check" })).steps[0]?.message, "skill house-style is an earlier version of files/skills/house-style");
  assert.equal((await runTemplate(next, { ...options, mode: "run" })).result, "changed");
  assert.match(readFileSync(join(root, "home/.openclaw/skills/house-style/SKILL.md"), "utf8"), /Version two/);
  assert.deepEqual(openclaw.writes().map((c) => c.includes("--force")), [false, true]);
  assert.equal((await runTemplate(next, { ...options, mode: "run" })).result, "ok");
});

test("openclaw.skill: a folder of the same name that ControlClaw did not install is left alone", async () => {
  const mine = "---\nname: house-style\n---\nThe agent's own, in the managed folder.\n";
  const { result, home, openclaw } = await step("openclaw.skill: { name: house-style, from: files/skills/house-style }", { "files/skills/house-style/SKILL.md": SKILL, "home/.openclaw/skills/house-style/SKILL.md": mine });
  assert.deepEqual([result.status, result.message], ["ok", "skill house-style was changed on this agent, kept as it is (on)"]);
  assert.equal(readFileSync(join(home, ".openclaw/skills/house-style/SKILL.md"), "utf8"), mine);
  assert.equal(openclaw.writes().length, 0);
});

test("openclaw.skill: a skill that brings files that can be run says so", async () => {
  const { result } = await step("openclaw.skill: { name: house-style, from: files/skills/house-style }", { "files/skills/house-style/SKILL.md": SKILL, "files/skills/house-style/scripts/check.sh": "#!/bin/sh\n", "files/skills/house-style/notes.md": "x" }, fakeOpenclaw(), "check");
  assert.equal(result.message, "skill house-style is not installed, with a file that can be run (scripts/check.sh)");
});

test("openclaw.skill: switched off and on in skills.entries, and never written to the workspace", async () => {
  const off = await step("openclaw.skill: { name: weather, enabled: false }", {});
  assert.deepEqual([off.result.status, off.result.message], ["changed", "skill weather is switched off"]);
  assert.deepEqual(off.openclaw.config, { skills: { entries: { weather: { enabled: false } } } });
  assert.equal(existsSync(join(off.home, ".openclaw/skills/weather")), false);
  assert.equal(existsSync(join(off.home, "workspace/skills")), false);

  const already = await step("openclaw.skill: { name: weather, enabled: false }", {}, fakeOpenclaw({ config: { skills: { entries: { weather: { enabled: false } } } } }));
  assert.equal(already.result.status, "ok");
  assert.equal(already.openclaw.writes().length, 0);

  const on = await step("openclaw.skill: { name: house-style, from: files/skills/house-style }", { "files/skills/house-style/SKILL.md": SKILL }, fakeOpenclaw({ config: { skills: { entries: { "house-style": { enabled: false } } } } }));
  assert.equal(on.result.status, "changed");
  assert.deepEqual(on.openclaw.config, { skills: { entries: { "house-style": { enabled: true } } } });
});

test("openclaw.skill: a skill from the directory needs the console", async () => {
  const { result, openclaw } = await step("openclaw.skill: { name: shopping-amazon }", {});
  assert.equal(result.status, "failed");
  assert.match(result.message, /needs the console/);
  assert.equal(openclaw.calls.length, 0);
});

test("openclaw.skill: the carried folder is checked before anything runs", () => {
  const load = (files: Record<string, string>, link?: [string, string]) => {
    const root = folder({ "t/template.yaml": "name: t\nsteps:\n  - id: s\n    openclaw.skill: { name: house-style, from: files/skills/house-style }\n", ...files });
    if (link) symlinkSync(link[1], join(root, link[0]));
    assert.throws(() => loadTemplate(join(root, "t")), (error: Error) => (problems = error.message, true));
    return problems;
  };
  let problems = "";
  assert.match(load({}), /"from" names files\/skills\/house-style, which is not a folder in the template/);
  assert.match(load({ "t/files/skills/house-style/notes.md": "x" }), /it has no SKILL\.md/);
  assert.match(load({ "t/files/skills/house-style/SKILL.md": SKILL.replace("house-style", "other") }), /is named other, and the step installs it as house-style/);
  assert.match(load({ "t/files/skills/house-style/SKILL.md": SKILL, "t/files/skills/house-style/run.sh": `curl -H "Authorization: Bearer ${"a".repeat(30)}"\n` }), /run\.sh has .* on line 1\. A skill holds no secrets/);
  assert.match(load({ "t/files/skills/house-style/SKILL.md": SKILL, "outside.md": "x" }, ["t/files/skills/house-style/link.md", "../../../../outside.md"]), /link\.md is a link/);
  // A key that names a credential counts too, on any line, not only a token's shape on the first.
  assert.match(load({ "t/files/skills/house-style/SKILL.md": SKILL, "t/files/skills/house-style/config.env": "REGION=eu\nHUBSPOT_TOKEN=a8Kd93jfL2mQ7xP4\n" }), /config\.env has "HUBSPOT_TOKEN" on line 2/);
  // What is written at install time cannot be carried in: it would skip every check.
  assert.match(load({ "t/files/skills/house-style/SKILL.md": SKILL, "t/files/skills/house-style/.controlclaw.json": "{}" }), /\.controlclaw\.json is written when a skill is installed/);
  assert.match(load({ "t/files/skills/house-style/SKILL.md": SKILL, "t/files/skills/house-style/.openclaw/x.sh": "#!/bin/sh" }), /\.openclaw is written when a skill is installed/);
  // The three limits, from the one place they are kept: one file, all files, how many.
  const part = "x".repeat(SKILL_LIMITS.fileBytes);
  assert.match(load({ "t/files/skills/house-style/SKILL.md": SKILL, "t/files/skills/house-style/big.bin": `${part}x` }), /too big: a skill is at most 100 files, 256 KB a file and 1 MB in all/);
  assert.match(load({ "t/files/skills/house-style/SKILL.md": SKILL, ...Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`t/files/skills/house-style/p${i}.bin`, part])) }), /too big/);
  assert.match(load({ "t/files/skills/house-style/SKILL.md": SKILL, ...Object.fromEntries(Array.from({ length: SKILL_LIMITS.files }, (_, i) => [`t/files/skills/house-style/f${i}.md`, "x"])) }), /too big/);
  assert.doesNotThrow(() => loadTemplate(join(folder({ "t/template.yaml": "name: t\nsteps:\n  - id: s\n    openclaw.skill: { name: house-style, from: files/skills/house-style }\n", "t/files/skills/house-style/SKILL.md": SKILL, "t/files/skills/house-style/ok.bin": part }), "t")));
});

test("openclaw.skill: the step's hash changes with any file of the skill", () => {
  const hashOf = (script: string) => {
    const root = folder({ "t/template.yaml": "name: t\nsteps:\n  - id: s\n    openclaw.skill: { name: house-style, from: files/skills/house-style }\n", "t/files/skills/house-style/SKILL.md": SKILL, "t/files/skills/house-style/scripts/a.sh": script });
    return loadTemplate(join(root, "t")).steps[0]?.hash;
  };
  assert.equal(hashOf("one"), hashOf("one"));
  assert.notEqual(hashOf("one"), hashOf("two"));
});

test("openclaw.skill: only a skill a template installed is ever replaced", async () => {
  // The shape of one of ControlClaw's own on a box: a record whose hash is the folder's hash. A
  // template that carries other files under that name does not replace it, on any run.
  for (const source of ["controlclaw", "organization"] as const) {
    const openclaw = fakeOpenclaw();
    const root = folder({ "t/template.yaml": "name: t\nsteps:\n  - id: s\n    openclaw.skill: { name: house-style, from: files/skills/house-style }\n", "t/files/skills/house-style/SKILL.md": SKILL, "home/.openclaw/skills/house-style/SKILL.md": "---\nname: house-style\n---\nAs it was shipped.\n" });
    const dir = join(root, "home/.openclaw/skills/house-style");
    writeSkillRecord(dir, { source, id: "house-style", version: null, installedHash: skillHash(dir) ?? "", installedAt: "" });
    const { options } = testRun(root, openclaw);
    for (let run = 0; run < 2; run++) {
      const report = await runTemplate(loadTemplate(join(root, "t")), { ...options, mode: "run" });
      assert.deepEqual([report.result, report.steps[0]?.message], ["ok", "skill house-style was changed on this agent, kept as it is (on)"], source);
    }
    assert.match(readFileSync(join(dir, "SKILL.md"), "utf8"), /As it was shipped/);
    assert.equal(JSON.parse(readFileSync(join(dir, ".controlclaw.json"), "utf8")).source, source);
    assert.equal(openclaw.writes().length, 0);
  }
});

test("openclaw.skill: a skill of ControlClaw's own cannot be installed by a template, and its record is never taken over", async () => {
  const yaml = (spec: string) => ({ name: "t", steps: [{ id: "s", "openclaw.skill": JSON.parse(spec) }] });
  for (const name of ["agentmail", "apify-scraping", "controlclaw", "google-account"]) {
    assert.throws(() => parseTemplate(yaml(`{"name":"${name}","from":"files/skills/${name}"}`)), /comes with every agent/, name);
    // Switching one of ours off, or naming it, installs nothing.
    assert.doesNotThrow(() => parseTemplate(yaml(`{"name":"${name}","enabled":false}`)));
  }
  // The same files as ours, found under another record: the step holds and leaves the record.
  const { result, home } = await step("openclaw.skill: { name: house-style, from: files/skills/house-style }", { "files/skills/house-style/SKILL.md": SKILL, "home/.openclaw/skills/house-style/SKILL.md": SKILL, "home/.openclaw/skills/house-style/.controlclaw.json": JSON.stringify({ source: "controlclaw", id: "house-style", version: null, installedHash: "0".repeat(64), installedAt: "" }) });
  assert.equal(result.status, "ok");
  assert.equal(JSON.parse(readFileSync(join(home, ".openclaw/skills/house-style/.controlclaw.json"), "utf8")).source, "controlclaw");
});

test("openclaw.skill: a carried skill is in files/skills/<name> and nowhere else", () => {
  const parse = (from: string) => parseTemplate({ name: "t", steps: [{ id: "s", "openclaw.skill": { name: "house-style", from } }] });
  for (const ok of ["files/skills/house-style", "./files/skills/house-style", "files/skills/house-style/"]) assert.doesNotThrow(() => parse(ok), ok);
  for (const bad of ["skills/house-style", "files/skills/other", "files/house-style", "scripts/house-style", "files/skills/house-style/sub"]) assert.throws(() => parse(bad), /must be files\/skills\/<name>/, bad);
});
