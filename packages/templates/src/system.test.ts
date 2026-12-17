import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildSystemIndex, INDEX_FILE, FILES_FILE, buildSystemFiles, SYSTEM_DIR } from "../scripts/build-system-index.js";
import { loadBundle } from "./bundle.js";
import { cleanTimeZone, cleanVar, fillVars, NeedsConfirmation } from "./kinds/types.js";
import { loadTemplate } from "./load.js";
import { publicReport, runTemplate, summary } from "./runner.js";
import { parseTemplate, TemplateError } from "./schema.js";
import { fakeOpenclaw, fakeSettings, folder, testRun } from "./testing.js";

/** System templates, and what applying one at create needs from the runner. */

test("the console's index of the system templates is up to date", () => {
  assert.deepEqual(JSON.parse(readFileSync(INDEX_FILE, "utf8")), JSON.parse(JSON.stringify(buildSystemIndex())), "run: pnpm --filter @controlclaw/templates build:index");
});

test("the console's copy of the system templates' files is up to date, and each is a template an organization could have saved", () => {
  const files = buildSystemFiles();
  assert.deepEqual(JSON.parse(readFileSync(FILES_FILE, "utf8")), JSON.parse(JSON.stringify(files)), "run: pnpm --filter @controlclaw/templates build:index");
  for (const [id, list] of Object.entries(files)) assert.doesNotThrow(() => loadBundle(list), id);
  // Every template the console offers has its files there.
  for (const id of ["personal-assistant", "software-factory", "chief-of-staff", "support", "blank"]) assert.ok(files[id], id);
});

test("blank has no steps and a run of it is ok; example lists its settings step with its values", async () => {
  const blank = loadTemplate(join(SYSTEM_DIR, "blank"));
  const s = { root: folder({ "home/workspace/.keep": "" }) };
  const { options, restarts } = testRun(s.root, fakeOpenclaw());
  const report = await runTemplate(blank, { ...options, mode: "run" });
  assert.deepEqual([report.result, report.steps.length, restarts.length, summary(report)], ["ok", 0, 0, "0 ok, 0 changed"]);
  const example = buildSystemIndex().templates.find((t) => t.id === "example");
  assert.deepEqual(example?.steps.find((step) => step.kind === "controlclaw.setting"), {
    id: "docs-access",
    kind: "controlclaw.setting",
    title: "Allow the example documentation site",
    optional: false,
    needs: [],
    setting: { tool: "egress_create_rule", values: { matchDomain: "docs.example.com", effect: "allow" } },
  });
});

test("a step's title is one short line", () => {
  const titled = parseTemplate({ name: "t", steps: [{ id: "a", title: " Write the note ", file: { path: "a", from: "f" } }] });
  assert.equal(titled.steps[0]?.title, "Write the note");
  assert.throws(() => parseTemplate({ name: "t", steps: [{ id: "a", title: "x".repeat(81), file: { path: "a", from: "f" } }] }), (e) => e instanceof TemplateError && /"title" must be one line/.test(e.problems[0] ?? ""));
});

test("the note and the name: cleaned to one line, filled into a file's text, never run", async () => {
  assert.equal(cleanVar("for Anna,\n sales\u0000 " + "x".repeat(300)).length, 200);
  assert.equal(cleanVar("a\nb\tc"), "a b c");
  assert.equal(cleanVar(42), "");
  assert.equal(fillVars("{{name}} is {{ note }}; {{other}} and ${note} stay", { note: "for Anna", name: "Helper", timeZone: "UTC" }), "Helper is for Anna; {{other}} and ${note} stay");

  const root = folder({
    "t/template.yaml": "name: t\nsteps:\n  - id: about\n    file: { path: ABOUT.md, from: about.md, fill: true }\n  - id: plain\n    file: { path: PLAIN.md, from: about.md }\n  - id: script\n    run: { apply: a.sh, verify: v.sh }",
    "t/about.md": "For: {{note}} ({{name}})\n",
    "t/a.sh": 'printf "%s|%s" "$CC_AGENT_NOTE" "$CC_AGENT_NAME" > "$CC_WORKSPACE/seen"',
    "t/v.sh": 'test -f "$CC_WORKSPACE/seen"',
    "home/workspace/.keep": "",
  });
  const { options } = testRun(root, fakeOpenclaw());
  // Text that would do harm if it were ever put on a command line.
  options.context.vars = { note: '$(touch /tmp/cc-pwned-note) `id` "; rm -rf ~', name: "Anna's helper", timeZone: "UTC" };
  const template = loadTemplate(join(root, "t"));
  assert.deepEqual((await runTemplate(template, { ...options, mode: "run" })).steps.map((r) => r.status), ["changed", "changed", "changed"]);
  assert.equal(readFileSync(join(root, "home/workspace/ABOUT.md"), "utf8"), 'For: $(touch /tmp/cc-pwned-note) `id` "; rm -rf ~ (Anna\'s helper)\n');
  assert.equal(readFileSync(join(root, "home/workspace/PLAIN.md"), "utf8"), "For: {{note}} ({{name}})\n");
  assert.equal(readFileSync(join(root, "home/workspace/seen"), "utf8"), '$(touch /tmp/cc-pwned-note) `id` "; rm -rf ~|Anna\'s helper');
  assert.equal(existsSync("/tmp/cc-pwned-note"), false);
  // The filled file holds, and a changed note is a difference.
  assert.equal((await runTemplate(template, { ...options, mode: "check" })).result, "ok");
  options.context.vars = { note: "for Bob", name: "Anna's helper", timeZone: "UTC" };
  assert.equal((await runTemplate(template, { ...options, mode: "check" })).steps[0]?.status, "would-change");
});

test("a run started at create goes on past a setting nobody confirmed; a run by hand stops", async () => {
  const root = folder({ "t/template.yaml": "name: t\nsteps:\n  - id: rule\n    controlclaw.setting: { tool: egress_create_rule, values: { matchDomain: a.com } }\n  - id: after\n    file: { path: a, from: a }", "t/a": "a", "home/workspace/.keep": "" });
  const settings = fakeSettings();
  settings.client.apply = async () => {
    throw new NeedsConfirmation("this change needs an owner to confirm the apply in the console. Nothing was changed.");
  };
  const { options } = testRun(root, fakeOpenclaw(), settings);
  const template = loadTemplate(join(root, "t"));
  const byHand = await runTemplate(template, { ...options, mode: "run", stateDir: undefined });
  assert.deepEqual(byHand.steps.map((r) => r.status), ["failed"]);
  const atCreate = await runTemplate(template, { ...options, mode: "run", skipUnconfirmed: true });
  assert.deepEqual(atCreate.steps.map((r) => [r.id, r.status]), [["rule", "unconfirmed"], ["after", "changed"]]);
  assert.deepEqual([atCreate.result, summary(atCreate)], ["changed", "0 ok, 1 changed, 1 waiting for an owner to confirm"]);
  assert.deepEqual(publicReport(atCreate).steps, [
    { id: "rule", kind: "controlclaw.setting", status: "unconfirmed", message: "an owner has to confirm" },
    { id: "after", kind: "file", status: "changed", message: "changed" },
  ]);
});

test("what the console is told has no message from the box, no log line and no value", async () => {
  const root = folder({
    "t/template.yaml": "name: t\nsteps:\n  - id: cfg\n    openclaw.config: { path: a.b, value: wanted-value-123 }\n  - id: script\n    run: { apply: a.sh, verify: v.sh }\n    needs: [secret:X_TOKEN]",
    "t/a.sh": "echo printed-by-the-script-456; exit 1",
    "t/v.sh": "exit 1",
    "home/workspace/.keep": "",
  });
  const { options } = testRun(root, fakeOpenclaw({ config: { a: { b: "current-value-789" } } }));
  const report = await runTemplate(loadTemplate(join(root, "t")), { ...options, mode: "run" });
  const told = publicReport(report);
  assert.deepEqual(told.steps, [
    { id: "cfg", kind: "openclaw.config", status: "changed", message: "changed" },
    { id: "script", kind: "run", status: "failed", message: "could not be applied" },
  ]);
  assert.deepEqual(told.needs, [{ step: "script", need: "secret:X_TOKEN" }]);
  assert.doesNotMatch(JSON.stringify(told), /wanted-value-123|current-value-789|printed-by-the-script-456|log/);
  const verify = publicReport(await runTemplate(loadTemplate(join(root, "t")), { ...options, mode: "verify" }));
  assert.deepEqual(verify.steps.map((s) => s.message), ["holds", "does not hold"]);
  writeFileSync(join(root, "t/v.sh"), "sleep 30");
});

test("--only runs the named steps and keeps what the last run said about the others", async () => {
  const root = folder({
    "t/template.yaml": "name: t\nsteps:\n  - id: a\n    file: { path: a, from: f }\n  - id: rule\n    controlclaw.setting: { tool: egress_create_rule, values: { matchDomain: a.com } }\n  - id: c\n    file: { path: c, from: f }",
    "t/f": "x",
    "home/workspace/.keep": "",
  });
  const settings = fakeSettings();
  const refuse = settings.client.apply;
  settings.client.apply = async () => {
    throw new NeedsConfirmation("this change needs an owner to confirm the apply in the console. Nothing was changed.");
  };
  const { options } = testRun(root, fakeOpenclaw(), settings);
  const template = loadTemplate(join(root, "t"));
  const first = await runTemplate(template, { ...options, mode: "run", skipUnconfirmed: true });
  assert.deepEqual(first.steps.map((r) => [r.id, r.status]), [["a", "changed"], ["rule", "unconfirmed"], ["c", "changed"]]);
  // The owner confirms; the agent runs only that step.
  settings.client.apply = refuse;
  const granted = fakeSettings({}, { granted: true });
  options.context.settings = granted.client;
  const second = await runTemplate(template, { ...options, mode: "run", skipUnconfirmed: true, only: ["rule"] });
  assert.deepEqual(second.steps.map((r) => [r.id, r.status, r.carried ?? false]), [["a", "changed", true], ["rule", "changed", false], ["c", "changed", true]]);
  assert.deepEqual(granted.applied.map((a) => a.stepId), ["rule"]);
  assert.equal(second.result, "changed");
  await assert.rejects(runTemplate(template, { ...options, mode: "run", only: ["nope"] }), /no step "nope"/);
});

test("a note cannot carry a line break of any kind", () => {
  assert.equal(cleanVar("a\u0085b\u2028c\u2029d\u009be"), "a b c d e");
});

test("a to-do item names a console page from a fixed list and carries no link or markup", () => {
  const todo = (item: Record<string, unknown>) => {
    try {
      return parseTemplate({ name: "t", todo: [item], steps: [] }).todo;
    } catch (error) {
      return (error as TemplateError).problems;
    }
  };
  assert.deepEqual(todo({ id: "channel", title: "Connect a channel", why: "So you can talk to it.", go: "connect-channel" }), [{ id: "channel", title: "Connect a channel", why: "So you can talk to it.", go: "connect-channel", secret: null, optional: false }]);
  assert.deepEqual(todo({ id: "token", title: "Add the token", why: "It opens pull requests with it.", go: "add-secret", secret: "GITHUB_TOKEN", optional: true }), [{ id: "token", title: "Add the token", why: "It opens pull requests with it.", go: "add-secret", secret: "GITHUB_TOKEN", optional: true }]);
  assert.match(String(todo({ id: "x", title: "Go", why: "Because.", go: "https://evil.example" })), /"go" must be one of connect-channel/);
  assert.match(String(todo({ id: "x", title: "See https://evil.example", why: "Because.", go: "files" })), /"title" must be one line of plain text/);
  assert.match(String(todo({ id: "x", title: "Go", why: "<a href=x>click</a>", go: "files" })), /"why" must be one line of plain text/);
  assert.match(String(todo({ id: "x", title: "Go", why: "Because.", go: "files", secret: "X_TOKEN" })), /"secret" is only for go: add-secret/);
  assert.match(String(todo({ id: "x", title: "Go", why: "Because.", go: "add-secret" })), /"secret" must be the secret's name/);
  assert.match(String(todo({ id: "x", title: "Go", why: "Because.", go: "files", url: "x" })), /unknown field "url"/);
  // Every shipped template's items are valid and point at a known page.
  for (const template of buildSystemIndex().templates) for (const item of template.todo) assert.ok(item.title && item.why && item.go, `${template.id}/${item.id}`);
});

test("an optional step that fails is recorded and the run goes on; a required one still stops it", async () => {
  const root = folder({
    "t/template.yaml": "name: t\nsteps:\n  - id: tool\n    optional: true\n    run: { apply: bad.sh, verify: bad.sh }\n  - id: after\n    file: { path: a, from: f }\n  - id: needed\n    run: { apply: bad.sh, verify: bad.sh }\n  - id: never\n    file: { path: b, from: f }",
    "t/bad.sh": "echo blocked; exit 1",
    "t/f": "x",
    "home/workspace/.keep": "",
  });
  const { options } = testRun(root, fakeOpenclaw());
  const report = await runTemplate(loadTemplate(join(root, "t")), { ...options, mode: "run" });
  assert.deepEqual(report.steps.map((r) => [r.id, r.status, r.optional ?? false]), [["tool", "failed", true], ["after", "changed", false], ["needed", "failed", false]]);
  assert.equal(report.result, "failed");
  // With only the optional one failing, the run is not a failed run.
  const soft = folder({ "t/template.yaml": "name: t\nsteps:\n  - id: tool\n    optional: true\n    run: { apply: bad.sh, verify: bad.sh }\n  - id: after\n    file: { path: a, from: f }", "t/bad.sh": "exit 1", "t/f": "x", "home/workspace/.keep": "" });
  const second = testRun(soft, fakeOpenclaw());
  const ok = await runTemplate(loadTemplate(join(soft, "t")), { ...second.options, mode: "run" });
  assert.deepEqual([ok.result, summary(ok), ok.steps.map((r) => r.status)], ["changed", "0 ok, 1 changed, 1 optional failed", ["failed", "changed"]]);
  assert.match(String((() => { try { parseTemplate({ name: "t", steps: [{ id: "a", optional: "yes", file: { path: "a", from: "f" } }] }); } catch (e) { return (e as TemplateError).problems; } })()), /"optional" must be true or false/);
});

test("the time zone is an IANA name or UTC, and a value can have words for when it is empty", () => {
  assert.deepEqual([cleanTimeZone("Europe/Lisbon"), cleanTimeZone("Mars/Olympus"), cleanTimeZone("; rm -rf ~"), cleanTimeZone(undefined)], ["Europe/Lisbon", "UTC", "UTC", "UTC"]);
  assert.equal(fillVars("For {{note|the person who set you up}}, in {{timeZone}}.", { note: "", name: "x", timeZone: "Europe/Rome" }), "For the person who set you up, in Europe/Rome.");
  assert.equal(fillVars("For {{note|the person who set you up}}.", { note: "Anna", name: "x", timeZone: "UTC" }), "For Anna.");
});
