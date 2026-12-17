import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { main as ccMain, fieldsFrom } from "./cli-cc.js";
import { main as runbookMain } from "./cli-runbook.js";
import { loadTemplate } from "./load.js";
import { closing, exitCode } from "./output.js";
import { publicReport, readState, runTemplate, summary, UnknownStep } from "./runner.js";
import { fakeOpenclaw, fakeSettings, folder, testRun } from "./testing.js";

const TEMPLATE = `name: sales
steps:
  - id: model
    openclaw.config: { path: agents.defaults.thinkingDefault, value: medium }
  - id: soul
    file: { path: SOUL.md, from: files/SOUL.md, ifMissing: true }
  - id: cli
    run: { apply: scripts/apply.sh, verify: scripts/verify.sh }
    needs: [secret:HUBSPOT_TOKEN]
    restart: openclaw
  - id: mouse
    line: { file: tmux.conf, match: '^set -g mouse', line: 'set -g mouse on' }
`;

function sample(apply = 'touch "$CC_WORKSPACE/cli-installed"') {
  const root = folder({
    "sales/template.yaml": TEMPLATE,
    "sales/files/SOUL.md": "soul",
    "sales/scripts/apply.sh": apply,
    "sales/scripts/verify.sh": 'test -f "$CC_WORKSPACE/cli-installed"',
    "home/workspace/.keep": "",
  });
  const openclaw = fakeOpenclaw();
  const { options, restarts } = testRun(root, openclaw);
  return { root, dir: join(root, "sales"), openclaw, options, restarts, template: () => loadTemplate(join(root, "sales")) };
}

test("check, run, run again: N would change, changed, all ok", async () => {
  const s = sample();
  const check = await runTemplate(s.template(), { ...s.options, mode: "check" });
  assert.equal(summary(check), "4 of 4 would change");
  assert.equal(exitCode(check), 2);
  assert.equal(s.openclaw.writes().length, 0);
  assert.equal(readState(s.options.stateDir as string, "sales"), null);

  const first = await runTemplate(s.template(), { ...s.options, mode: "run" });
  assert.deepEqual(first.steps.map((r) => r.status), ["changed", "changed", "changed", "changed"]);
  assert.equal(summary(first), "0 ok, 4 changed. OpenClaw was restarted");
  assert.equal(s.restarts.length, 1);

  const second = await runTemplate(s.template(), { ...s.options, mode: "run" });
  assert.deepEqual(second.steps.map((r) => r.status), ["ok", "ok", "ok", "ok"]);
  assert.deepEqual([second.result, second.restart, exitCode(second)], ["ok", "not-needed", 0]);
  assert.equal(s.restarts.length, 1);
  assert.equal(summary(await runTemplate(s.template(), { ...s.options, mode: "verify" })), "4 of 4 hold");
});

test("the run stops at the first failure; --from continues, and the restart that was owed happens then", async () => {
  const s = sample('touch "$CC_WORKSPACE/cli-installed"; echo "cannot reach hubspot" >&2; exit 1');
  const stopped = await runTemplate(s.template(), { ...s.options, mode: "run" });
  assert.deepEqual(stopped.steps.map((r) => [r.id, r.status]), [["model", "changed"], ["soul", "changed"], ["cli", "failed"]]);
  assert.equal(stopped.steps[2]?.message, "scripts/apply.sh failed: cannot reach hubspot");
  assert.equal(exitCode(stopped), 1);
  assert.equal(s.restarts.length, 0);
  assert.match(closing(stopped, { from: (id) => `cc-runbook run sales --from ${id}` }).join("\n"), /Stopped at step "cli"\. Fix it, then continue with: cc-runbook run sales --from cli/);

  // The script is repaired. Its verify passes now, so the step is ok and nothing asks for a restart.
  writeFileSync(join(s.dir, "scripts/apply.sh"), "true");
  const resumed = await runTemplate(s.template(), { ...s.options, mode: "run", from: "cli" });
  assert.deepEqual(resumed.steps.map((r) => [r.id, r.status]), [["model", "changed"], ["soul", "changed"], ["cli", "ok"], ["mouse", "changed"]]);
  assert.equal(resumed.result, "changed");
  assert.equal(s.openclaw.writes().length, 1);
});

test("--from past a step that failed does not report that failure as this run's", async () => {
  const s = sample("exit 1");
  await runTemplate(s.template(), { ...s.options, mode: "run" });
  const skipped = await runTemplate(s.template(), { ...s.options, mode: "run", from: "mouse" });
  assert.deepEqual(skipped.steps.map((r) => [r.id, r.status]), [["model", "changed"], ["soul", "changed"], ["mouse", "changed"]]);
  assert.equal(skipped.result, "changed");
  assert.doesNotMatch(closing(skipped, { from: (id) => id }).join("\n"), /Stopped at/);
});

test("a restart owed by a run that stopped is done by the run that finishes", async () => {
  const root = folder({
    "t/template.yaml": "name: t\nsteps:\n  - id: a\n    file: { path: a, from: a }\n    restart: openclaw\n  - id: b\n    run: { apply: b.sh, verify: v.sh }",
    "t/a": "a",
    "t/b.sh": "exit 1",
    "t/v.sh": 'test -f "$CC_WORKSPACE/b"',
  });
  const { options, restarts } = testRun(root, fakeOpenclaw());
  const stopped = await runTemplate(loadTemplate(join(root, "t")), { ...options, mode: "run" });
  assert.deepEqual([stopped.restart, restarts.length], ["pending", 0]);
  writeFileSync(join(root, "t/b.sh"), 'touch "$CC_WORKSPACE/b"');
  const resumed = await runTemplate(loadTemplate(join(root, "t")), { ...options, mode: "run", from: "b" });
  assert.deepEqual([resumed.restart, restarts.length, resumed.result], ["done", 1, "changed"]);
});

test("no restart when the step that asks for one did not change", async () => {
  const s = sample();
  writeFileSync(join(s.root, "home/workspace/cli-installed"), "");
  const report = await runTemplate(s.template(), { ...s.options, mode: "run" });
  assert.deepEqual([report.steps[2]?.status, report.restart, s.restarts.length], ["ok", "not-needed", 0]);
});

test("the state file has each step's result and no secret", async () => {
  const s = sample('echo "using token=sk-live-123456789 for hubspot"; echo "Authorization: Bearer abcdefghijklmnop"; touch "$CC_WORKSPACE/cli-installed"');
  await runTemplate(s.template(), { ...s.options, mode: "run" });
  const text = readFileSync(join(s.options.stateDir as string, "sales.json"), "utf8");
  const state = JSON.parse(text);
  assert.deepEqual(Object.keys(state.steps[2]), ["id", "kind", "status", "message", "log", "hash", "at"]);
  assert.deepEqual(state.needs, [{ step: "cli", need: "secret:HUBSPOT_TOKEN" }]);
  assert.doesNotMatch(text, /sk-live-123456789|abcdefghijklmnop/);
  assert.equal(state.steps[2].log.length, 2);
});

test("--from an unknown step names the steps there are", async () => {
  const s = sample();
  await assert.rejects(runTemplate(s.template(), { ...s.options, mode: "run", from: "nope" }), (e) => e instanceof UnknownStep && e.message === 'no step "nope" in sales. The steps are: model, soul, cli, mouse');
});

test("a ControlClaw setting without a confirmed apply stops the run with a clear message", async () => {
  const root = folder({ "t/template.yaml": "name: t\nsteps:\n  - id: rule\n    controlclaw.setting: { tool: egress_create_rule, values: { matchDomain: a.com } }\n  - id: after\n    file: { path: a, from: a }", "t/a": "a" });
  const { options } = testRun(root, fakeOpenclaw(), fakeSettings());
  const report = await runTemplate(loadTemplate(join(root, "t")), { ...options, mode: "run" });
  assert.deepEqual(report.steps.map((r) => [r.id, r.status, r.message]), [["rule", "failed", "this change needs an owner to confirm the apply in the console. Nothing was changed."]]);
});

test("cc-runbook: a schema error runs nothing and exits 64", async () => {
  const root = folder({ "t/template.yaml": "name: t\nsteps:\n  - id: model\n    openclaw.config: { path: a.b, valeu: 1 }" });
  const err: string[] = [];
  assert.equal(await runbookMain(["run", join(root, "t")], () => undefined, (l) => err.push(l)), 64);
  assert.equal(err.join("\n"), 'The template has 2 problems. Nothing was run.\n  template: step "model": "value" is missing in openclaw.config\n  template: step "model": unknown field "valeu" in openclaw.config');
  assert.equal(await runbookMain(["verify", join(root, "t"), "--check"], () => undefined, () => undefined), 64);
  assert.equal(await runbookMain(["apply"], () => undefined, () => undefined), 64);
});

test("cc-runbook: prints a line per step and the count", async () => {
  const root = folder({ "t/template.yaml": "name: t\nsteps:\n  - id: mouse\n    line: { file: tmux.conf, match: '^set -g mouse', line: 'set -g mouse on' }", "t/files/n.md": "notes" });
  const before = { ...process.env };
  Object.assign(process.env, { HOME: join(root, "home"), CC_RUNBOOK_STATE: join(root, "state"), KEYS_DIR: join(root, "none") });
  try {
    const out: string[] = [];
    assert.equal(await runbookMain(["run", join(root, "t"), "--check"], (l) => out.push(l)), 2);
    assert.deepEqual(out, ["would change mouse  tmux.conf is missing", "", "t: 1 of 1 would change"]);
    out.length = 0;
    assert.equal(await runbookMain(["run", join(root, "t")], (l) => out.push(l)), 0);
    assert.deepEqual(out, ["changed      mouse  tmux.conf has the line", "", "t: 0 ok, 1 changed"]);
    out.length = 0;
    assert.equal(await ccMain(["ensure", "line", "file=tmux.conf", "match=^set -g status", "line=set -g status off"], (l) => out.push(l)), 0);
    assert.deepEqual(out, ["changed      tmux.conf has the line"]);
    assert.equal(readFileSync(join(root, "home/.openclaw/workspace/tmux.conf"), "utf8"), "set -g mouse on\nset -g status off\n");
    assert.equal(await ccMain(["ensure", "file", "path=notes.md", "from=files/n.md", "--dir", join(root, "t")], (l) => out.push(l)), 0);
    assert.equal(readFileSync(join(root, "home/.openclaw/workspace/notes.md"), "utf8"), "notes");
    const err: string[] = [];
    assert.equal(await ccMain(["ensure", "file", "path=notes.md", "from=files/gone.md", "--dir", join(root, "t")], () => undefined, (l) => err.push(l)), 64);
    assert.deepEqual(err.splice(0), ['"from" names files/gone.md, which is not a file in t/']);
    assert.equal(await ccMain(["ensure", "line", "file=x", "match=^a"], () => undefined, (l) => err.push(l)), 64);
    assert.deepEqual(err, ['"line" is missing in line']);
    assert.equal(await ccMain(["ensure", "pkg", "name=x"], () => undefined, () => undefined), 64);
  } finally {
    for (const key of ["HOME", "CC_RUNBOOK_STATE", "KEYS_DIR"]) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  }
});

test("cc-ensure reads field=value pairs, with JSON values and nested fields", () => {
  assert.deepEqual(fieldsFrom(["package=@openclaw/brave-search", "enabled=true", "config.maxResults=8", "config.region=eu"]), {
    package: "@openclaw/brave-search",
    enabled: true,
    config: { maxResults: 8, region: "eu" },
  });
  assert.deepEqual(fieldsFrom(["path=agents.defaults.timeoutSeconds", "value=600"]), { path: "agents.defaults.timeoutSeconds", value: 600 });
  assert.deepEqual(fieldsFrom(["file=~/x", "match=^[0-9]", "line=1"]), { file: "~/x", match: "^[0-9]", line: "1" });
  assert.throws(() => fieldsFrom(["nope"]), /is not field=value/);
});

test("check with noScripts: a script step is not run and is said to be checked when applied", async () => {
  const root = folder({
    "t/template.yaml": "name: t\nsteps:\n  - id: mouse\n    line: { file: tmux.conf, match: '^set -g mouse', line: 'set -g mouse on' }\n  - id: tool\n    run: { apply: scripts/apply.sh, verify: scripts/verify.sh }",
    "t/scripts/apply.sh": "#!/bin/bash\ntouch \"$HOME/applied\"\n",
    "t/scripts/verify.sh": "#!/bin/bash\ntouch \"$CC_TEMPLATE_DIR/verified\"\nexit 1\n",
  });
  const { options } = testRun(root, fakeOpenclaw(), fakeSettings());
  const report = await runTemplate(loadTemplate(join(root, "t")), { ...options, mode: "check", noScripts: true });
  assert.deepEqual(publicReport(report).steps.map((s) => [s.id, s.status, s.message]), [["mouse", "would-change", "would change"], ["tool", "would-change", "checked when applied"]]);
  assert.equal(existsSync(join(root, "t/verified")), false);
  // Without it the check runs the script, as before.
  const full = await runTemplate(loadTemplate(join(root, "t")), { ...options, mode: "check" });
  assert.equal(publicReport(full).steps[1]?.message, "would change");
  assert.equal(existsSync(join(root, "t/verified")), true);
  // Only a check takes it: a run still runs every script.
  assert.equal(await runbookMain(["run", join(root, "t"), "--no-scripts"], () => undefined, () => undefined), 64);
});

test("cc-runbook facts: the name, the hash of the files and the steps, with nothing run", async () => {
  const files = {
    "t/template.yaml": "name: t\nsteps:\n  - id: mouse\n    line: { file: tmux.conf, match: '^set -g mouse', line: 'set -g mouse on' }\n  - id: tool\n    run: { apply: scripts/apply.sh, verify: scripts/verify.sh }",
    "t/scripts/apply.sh": "#!/bin/bash\nexit 0\n",
    "t/scripts/verify.sh": "#!/bin/bash\nexit 0\n",
  };
  const root = folder(files);
  const out: string[] = [];
  assert.equal(await runbookMain(["facts", join(root, "t")], (l) => out.push(l)), 0);
  const facts = JSON.parse(out[0] as string) as { name: string; hash: string; steps: Array<{ id: string; kind: string }> };
  assert.equal(facts.name, "t");
  assert.deepEqual(facts.steps, [{ id: "mouse", kind: "line" }, { id: "tool", kind: "run" }]);
  assert.match(facts.hash, /^[a-f0-9]{64}$/);
  // Another file, another hash.
  const other = folder({ ...files, "t/scripts/apply.sh": "#!/bin/bash\nexit 1\n" });
  const second: string[] = [];
  assert.equal(await runbookMain(["facts", join(other, "t")], (l) => second.push(l)), 0);
  assert.notEqual((JSON.parse(second[0] as string) as { hash: string }).hash, facts.hash);
});
