import assert from "node:assert/strict";
import { statSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main as ensure } from "./cli-cc.js";
import { loadBundle } from "./bundle.js";
import { checkNotesSet, notesHash, parseNotesPayload, type NotesPayload } from "./notes-directory.js";
import { installedNotes, notesSetHash, readNotesRecord, removeNotesRecord, reportNotes } from "./notes-folder.js";
import { installNotesPayload, NOTES_STEP } from "./notes-install.js";
import { parseTemplate, TemplateError } from "./schema.js";
import type { SkillFile } from "./skill-files.js";
import { templateSummary } from "./summary.js";
import { fakeOpenclaw, testRun } from "./testing.js";

/**
 * A stand-in for the root helper: the same two commands, in a folder the test owns, with no sudo.
 * The real one is the Ansible role's `files/cc-notes`, tried on a box.
 */
const HELPER = `#!/bin/bash
set -euo pipefail
ROOT="$CC_TEST_NOTES"
echo "$@" >> "$ROOT/../calls"
case "$1" in
  put) [ -n "\${CC_TEST_REFUSE:-}" ] && { echo "cc-notes: refused" >&2; exit 65; }; rm -rf "$ROOT/$2"; mkdir -p "$ROOT"; cp -r "$3" "$ROOT/$2" ;;
  remove) rm -rf "$ROOT/$2" ;;
esac
`;

function box() {
  const dir = mkdtempSync(join(tmpdir(), "cc-notes-"));
  const root = join(dir, "shared-notes");
  mkdirSync(root);
  writeFileSync(join(dir, "cc-notes"), HELPER);
  chmodSync(join(dir, "cc-notes"), 0o755);
  process.env.CC_TEST_NOTES = root;
  delete process.env.CC_TEST_REFUSE;
  const { options } = testRun(dir, fakeOpenclaw());
  const context = { ...options.context, notes: { root, helper: [join(dir, "cc-notes")] } };
  const calls = () => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : []);
  return { dir, root, home: context.home, run: { ...options, context }, calls };
}

type Entry = [path: string, content: string];
const GOOD: Entry[] = [["prices.md", "# Prices\n\nThe small plan is 19 euros.\n"], ["people/who.md", "# Who is who\n\nAnna runs sales.\n"]];
function payload(entries: Entry[], always: string | null = null, over: Partial<NotesPayload["set"]> = {}) {
  const files: SkillFile[] = entries.map(([path, content]) => ({ path, content: Buffer.from(content), executable: false }));
  const parsed = parseNotesPayload({ kind: "notes", hash: notesHash(files, always), set: { name: "products", id: "skl-abcdefgh1234", version: 2, always, ...over }, files: entries.map(([path, content]) => ({ path, content })) });
  assert.ok(parsed);
  return parsed;
}

test("a set from the console is put in the notes folder through the helper, with the agent's record of it", async () => {
  const b = box();
  const parsed = payload(GOOD, "prices.md");
  const report = await installNotesPayload(parsed, { ...b.run, as: "snt-abcdefgh1234", mode: "run" });
  assert.deepEqual(report.steps.map((s) => [s.id, s.kind, s.status]), [[NOTES_STEP, "openclaw.notes", "changed"]]);
  assert.equal(readFileSync(join(b.root, "products/people/who.md"), "utf8"), GOOD[1]?.[1]);
  assert.equal(b.calls().length, 1);
  assert.match(b.calls()[0] ?? "", /^put products /);
  // The staging folder and the run's folder are gone; only the record is kept in the agent's home.
  assert.deepEqual(readdirSync(join(b.home, ".controlclaw")), ["notes"]);
  const record = readNotesRecord(b.home, "products");
  assert.deepEqual({ ...record, installedAt: "" }, { source: "organization", id: "skl-abcdefgh1234", version: "2", payload: "snt-abcdefgh1234", hash: parsed.payload.hash, always: "prices.md", installedAt: "" });

  // What the agent reports is the hash the console has for that version.
  assert.deepEqual(reportNotes(b.home, b.run.context.notes), [{ name: "products", hash: parsed.payload.hash, source: "organization", id: "skl-abcdefgh1234", version: "2", installedHash: parsed.payload.hash }]);

  // A second run finds it in place and calls nothing.
  const again = await installNotesPayload(parsed, { ...b.run, as: "snt-abcdefgh1234", mode: "run" });
  assert.equal(again.steps[0]?.status, "ok");
  assert.equal(b.calls().length, 1);
});

test("a set that was changed on the agent has another hash in the report, and the same payload puts it back", async () => {
  const b = box();
  const parsed = payload(GOOD);
  await installNotesPayload(parsed, { ...b.run, as: "snt-abcdefgh1234", mode: "run" });
  writeFileSync(join(b.root, "products/prices.md"), "# Prices\n\nEverything is free.\n");
  const reported = reportNotes(b.home, b.run.context.notes)[0];
  assert.notEqual(reported?.hash, parsed.payload.hash);
  assert.equal(reported?.installedHash, parsed.payload.hash);

  const check = await installNotesPayload(parsed, { ...b.run, as: "snt-abcdefgh1234", mode: "check" });
  assert.equal(check.steps[0]?.status, "would-change");
  assert.match(readFileSync(join(b.root, "products/prices.md"), "utf8"), /free/);

  const back = await installNotesPayload(parsed, { ...b.run, as: "snt-abcdefgh1234", mode: "run" });
  assert.equal(back.steps[0]?.status, "changed");
  assert.equal(reportNotes(b.home, b.run.context.notes)[0]?.hash, parsed.payload.hash);
});

test("a newer version replaces the set: a file that is no longer in it is gone", async () => {
  const b = box();
  await installNotesPayload(payload(GOOD), { ...b.run, as: "snt-abcdefgh1234", mode: "run" });
  const next = payload([["prices.md", "# Prices\n\nThe small plan is 25 euros.\n"]], null, { version: 3 });
  await installNotesPayload(next, { ...b.run, as: "snt-zzzzzzzz9999", mode: "run" });
  assert.equal(existsSync(join(b.root, "products/people/who.md")), false);
  assert.equal(readNotesRecord(b.home, "products")?.version, "3");
});

test("a helper that refuses is a failed step with its last line, and no record is written", async () => {
  const b = box();
  process.env.CC_TEST_REFUSE = "1";
  const report = await installNotesPayload(payload(GOOD), { ...b.run, as: "snt-abcdefgh1234", mode: "run" });
  delete process.env.CC_TEST_REFUSE;
  assert.equal(report.steps[0]?.status, "failed");
  assert.match(report.steps[0]?.message ?? "", /could not be put in place: cc-notes: refused/);
  assert.equal(readNotesRecord(b.home, "products"), null);
  assert.deepEqual(reportNotes(b.home, b.run.context.notes), []);
});

test("a set with no record is reported with its files' hash and no source", async () => {
  const b = box();
  const parsed = payload(GOOD);
  await installNotesPayload(parsed, { ...b.run, as: "snt-abcdefgh1234", mode: "run" });
  removeNotesRecord(b.home, "products");
  assert.deepEqual(reportNotes(b.home, b.run.context.notes), [{ name: "products", hash: parsed.payload.hash, source: null, id: null, version: null, installedHash: null }]);
  // Folders that are not a set's name are not reported.
  mkdirSync(join(b.root, ".new-abc"));
  mkdirSync(join(b.root, "_always"));
  assert.equal(reportNotes(b.home, b.run.context.notes).length, 1);
});

test("openclaw.notes in a template: files/notes/<set>, Markdown only, shown in the summary", () => {
  const yaml = "name: sales\nsteps:\n  - id: notes\n    openclaw.notes: { set: products, from: files/notes/products }\n";
  const bundle = loadBundle([{ path: "template.yaml", content: yaml, executable: false }, ...GOOD.map(([path, content]) => ({ path: `files/notes/products/${path}`, content, executable: false }))]);
  const files: SkillFile[] = GOOD.map(([path, content]) => ({ path, content: Buffer.from(content), executable: false }));
  const set = checkNotesSet(files, null);
  assert.ok(set.ok);
  assert.deepEqual(templateSummary("sales", bundle).steps[0]?.notes, { set: "products", from: "files/notes/products", hash: set.set.hash, files: ["people/who.md", "prices.md"] });

  const refused = (extra: Array<{ path: string; content: string; executable: boolean }>, text = yaml) => {
    try {
      loadBundle([{ path: "template.yaml", content: text, executable: false }, ...extra]);
    } catch (error) {
      assert.ok(error instanceof TemplateError);
      return error.problems.join("\n");
    }
    return assert.fail("the template was taken");
  };
  assert.match(refused([{ path: "files/notes/products/run.sh", content: "echo hi\n", executable: false }]), /notes are Markdown files/);
  assert.match(refused([{ path: "files/notes/products/a.md", content: "#!/bin/sh\n", executable: false }]), /never run/);
  assert.match(refused([]), /not a folder in the template/);
  assert.throws(() => parseTemplate({ name: "x", steps: [{ id: "n", "openclaw.notes": { set: "products", from: "files/skills/products" } }] }), /files\/notes\/<set>/);
  assert.throws(() => parseTemplate({ name: "x", steps: [{ id: "n", "openclaw.notes": { set: "../x" } }] }), TemplateError);
  // A bare name is one of the console's sets: valid in a template, and not something a hand can run.
  assert.equal(parseTemplate({ name: "x", steps: [{ id: "n", "openclaw.notes": { set: "products" } }] }).steps[0]?.kind, "openclaw.notes");
});

test("cc-ensure notes: the short name of the kind", async () => {
  const err: string[] = [];
  assert.equal(await ensure(["ensure", "notes", "set=Bad Name"], () => undefined, (l) => err.push(l)), 64);
  assert.match(err.join("\n"), /lowercase letters, digits and dashes/);
});

test("a set larger than a skill may be is put all the same: the folder is listed with a set's limits", async () => {
  const b = box();
  const many: Entry[] = Array.from({ length: 150 }, (_, i) => [`n/${String(i).padStart(3, "0")}.md`, `# Note ${i}\n\n${"word ".repeat(1800)}\n`]);
  const parsed = payload(many);
  assert.ok(parsed.files.reduce((sum, f) => sum + f.content.length, 0) > 1_200_000);
  const report = await installNotesPayload(parsed, { ...b.run, as: "snt-abcdefgh1234", mode: "run" });
  assert.equal(report.steps[0]?.status, "changed", report.steps[0]?.message);
  assert.equal(reportNotes(b.home, b.run.context.notes)[0]?.hash, parsed.payload.hash);
});

test("a report does not read a set's files again while its folder is as it was, and reads them when anything changed", async () => {
  const b = box();
  const parsed = payload(GOOD);
  await installNotesPayload(parsed, { ...b.run, as: "snt-abcdefgh1234", mode: "run" });
  const place = b.run.context.notes;
  let reads = 0;
  const read: typeof installedNotes = (root, set) => (reads++, installedNotes(root, set));
  assert.equal(reportNotes(b.home, place, read)[0]?.hash, parsed.payload.hash);
  reads = 0;
  for (let i = 0; i < 5; i++) assert.equal(reportNotes(b.home, place, read)[0]?.hash, parsed.payload.hash);
  assert.equal(reads, 0);
  // The same size and the same time on the file, other content: the change time tells.
  const file = join(b.root, "products/prices.md");
  const before = statSync(file);
  writeFileSync(file, readFileSync(file, "utf8").replace("19", "91"));
  utimesSync(file, before.atime, before.mtime);
  assert.equal(statSync(file).size, before.size);
  assert.notEqual(reportNotes(b.home, place, read)[0]?.hash, parsed.payload.hash);
  assert.equal(reads, 1);
  // A file added, a file removed, and which file is always loaded: each is another answer.
  const changed = notesSetHash(b.root, "products", null);
  writeFileSync(join(b.root, "products/new.md"), "# New\n");
  const added = notesSetHash(b.root, "products", null);
  assert.notEqual(added, changed);
  rmSync(join(b.root, "products/new.md"));
  assert.equal(notesSetHash(b.root, "products", null), changed);
  assert.notEqual(notesSetHash(b.root, "products", "prices.md"), changed);
  // Gone, or not a set of files: null, and not the answer kept from before.
  rmSync(join(b.root, "products"), { recursive: true });
  assert.equal(notesSetHash(b.root, "products", null), null);
});
