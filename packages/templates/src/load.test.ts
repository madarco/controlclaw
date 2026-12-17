import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadTemplate } from "./load.js";
import { TemplateError } from "./schema.js";
import { folder } from "./testing.js";

const problems = (dir: string): string[] => {
  try {
    loadTemplate(dir);
    return [];
  } catch (error) {
    assert.ok(error instanceof TemplateError);
    return error.problems;
  }
};

test("bundles run first, in order, each once, and their ids carry the bundle's name", () => {
  const root = folder({
    "sales/template.yaml": "name: sales\nuses: [bundles/search, bundles/crm]\nsteps:\n  - id: soul\n    file: { path: SOUL.md, from: files/SOUL.md }",
    "sales/files/SOUL.md": "hi",
    "bundles/search/template.yaml": "name: search\nsteps:\n  - id: plugin\n    openclaw.plugin: { id: brave }",
    "bundles/crm/template.yaml": "name: crm\nuses: [bundles/search]\nsteps:\n  - id: cli\n    run: { apply: a.sh, verify: v.sh }",
    "bundles/crm/a.sh": "true",
    "bundles/crm/v.sh": "true",
  });
  const template = loadTemplate(join(root, "sales"));
  assert.deepEqual(template.steps.map((s) => s.id), ["search/plugin", "crm/cli", "soul"]);
  assert.equal(template.steps[1]?.dir, join(root, "bundles/crm"));
  assert.equal(template.steps[2]?.bundle, null);
});

test("a step's hash changes when a file it names changes", () => {
  const make = (content: string) => loadTemplate(join(folder({ "t/template.yaml": "name: t\nsteps:\n  - id: soul\n    file: { path: SOUL.md, from: SOUL.md }", "t/SOUL.md": content }), "t"));
  assert.equal(make("a").steps[0]?.hash, make("a").steps[0]?.hash);
  assert.notEqual(make("a").steps[0]?.hash, make("b").steps[0]?.hash);
});

test("a missing file, a missing bundle and a bundle's own problems are all reported before anything runs", () => {
  const root = folder({
    "t/template.yaml": "name: t\nuses: [bundles/gone, bundles/bad]\nsteps:\n  - id: cli\n    run: { apply: scripts/a.sh, verify: scripts/v.sh }",
    "t/scripts/v.sh": "true",
    "bundles/bad/template.yaml": "name: bad\nsteps:\n  - id: x\n    file: { path: a }",
  });
  assert.deepEqual(problems(join(root, "t")), [
    `bundle bundles/gone: no template.yaml in ${join(root, "bundles/gone")}`,
    'bundle bundles/bad: step "x": "from" is missing in file',
    'template: step "cli": "apply" names scripts/a.sh, which is not a file in t/',
  ]);
});

test("a symlink that points out of the template folder is refused", () => {
  const root = folder({ "t/template.yaml": "name: t\nsteps:\n  - id: cli\n    run: { apply: scripts/a.sh, verify: scripts/a.sh }", "outside.sh": "true" });
  mkdirSync(join(root, "t/scripts"));
  symlinkSync(join(root, "outside.sh"), join(root, "t/scripts/a.sh"));
  assert.equal(problems(join(root, "t")).length, 2);
});

test("a bundle that uses itself, and invalid YAML, are problems", () => {
  const root = folder({ "t/template.yaml": "name: t\nuses: [bundles/a]", "bundles/a/template.yaml": "name: a\nuses: [bundles/a]\nsteps: []", "y/template.yaml": "name: [" });
  assert.deepEqual(problems(join(root, "t")), ["bundle bundles/a: bundle bundles/a uses itself"]);
  assert.match(problems(join(root, "y"))[0] ?? "", /^template: template.yaml is not valid YAML/);
});
