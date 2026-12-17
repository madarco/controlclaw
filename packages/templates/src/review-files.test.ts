import assert from "node:assert/strict";
import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { main as runbook } from "./cli-runbook.js";
import { loadTemplate } from "./load.js";
import { reviewFiles } from "./review.js";
import { folder } from "./testing.js";

/** The files a template keeps as the agent has them, for a person to compare with the template's text. */

const YAML = `name: t
steps:
  - id: soul
    title: Write the agent's instructions
    file: { path: SOUL.md, from: files/SOUL.md, ifMissing: true, fill: true }
  - id: agents
    file: { path: AGENTS.md, from: files/AGENTS.md, ifMissing: true }
  - id: rc
    file: { path: tools/toolrc, from: files/toolrc, ifMissing: true }
  - id: always
    file: { path: NOTES.md, from: files/AGENTS.md }
  - id: rule
    line: { file: RULES.md, match: '^Discounts: ', line: 'Discounts: ask first' }
`;

test("only the files a template never overwrites, with the template's text filled in, where the Files page finds them", () => {
  const root = folder({ "t/template.yaml": YAML, "t/files/SOUL.md": "You are {{name}}, for {{note|your team}}.\n", "t/files/AGENTS.md": "How you work.\n", "t/files/toolrc": "color = on\n", "home/.openclaw/workspace/SOUL.md": "I am the old soul.\n" });
  const home = join(root, "home");
  utimesSync(join(home, ".openclaw/workspace/SOUL.md"), new Date("2026-10-01T10:00:00Z"), new Date("2026-10-01T10:00:00Z"));
  const ctx = { home, workspace: join(home, ".openclaw", "workspace"), vars: { note: "Anna", name: "Helper", timeZone: "UTC" } };
  const files = reviewFiles(loadTemplate(join(root, "t")), ctx);
  assert.deepEqual(files, [
    { step: "soul", title: "Write the agent's instructions", path: ".openclaw/workspace/SOUL.md", text: "You are Helper, for Anna.\n", exists: true, stamp: "2026-10-01T10:00:00.000Z:19" },
    { step: "agents", title: "agents", path: ".openclaw/workspace/AGENTS.md", text: "How you work.\n", exists: false, stamp: null },
    { step: "rc", title: "rc", path: ".openclaw/workspace/tools/toolrc", text: "color = on\n", exists: false, stamp: null },
  ]);
  // The stamp changes when the file is written again, and holds nothing of what is in it.
  writeFileSync(join(home, ".openclaw/workspace/SOUL.md"), "I am the new soul, edited.\n");
  const after = reviewFiles(loadTemplate(join(root, "t")), ctx)[0];
  assert.notEqual(after?.stamp, files[0]?.stamp);
  assert.doesNotMatch(after?.stamp ?? "", /soul/);
});

test("cc-runbook review prints them as JSON and changes nothing", async () => {
  const root = folder({ "t/template.yaml": YAML, "t/files/SOUL.md": "You are {{name}}.\n", "t/files/AGENTS.md": "x\n", "t/files/toolrc": "y\n", "vars.json": JSON.stringify({ name: "Helper", note: "" }), "home/.openclaw/workspace/.keep": "" });
  const before = { ...process.env };
  Object.assign(process.env, { HOME: join(root, "home"), CC_RUNBOOK_STATE: join(root, "state"), KEYS_DIR: join(root, "none") });
  delete process.env.CC_WORKSPACE;
  try {
    const out: string[] = [];
    assert.equal(await runbook(["review", join(root, "t"), "--vars", join(root, "vars.json")], (l) => out.push(l)), 0);
    const got = JSON.parse(out.join("\n")) as { template: string; files: Array<{ step: string; path: string; text: string; exists: boolean }> };
    assert.equal(got.template, "t");
    assert.deepEqual(got.files.map((f) => [f.step, f.path, f.exists]), [["soul", ".openclaw/workspace/SOUL.md", false], ["agents", ".openclaw/workspace/AGENTS.md", false], ["rc", ".openclaw/workspace/tools/toolrc", false]]);
    assert.equal(got.files[0]?.text, "You are Helper.\n");
    assert.equal(await runbook(["review", join(root, "t"), "--check"], () => undefined, () => undefined), 64);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
  }
});
