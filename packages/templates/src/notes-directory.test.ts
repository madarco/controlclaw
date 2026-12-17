import assert from "node:assert/strict";
import { test } from "node:test";
import { checkNotesSet, isNotesPayloadId, notesHash, notesNameProblem, parseNotesPayload } from "./notes-directory";
import type { SkillFile } from "./skill-files";
import { NOTES_LIMITS } from "./skill-names";

const file = (path: string, content: string | Buffer, executable = false): SkillFile => ({ path, content: typeof content === "string" ? Buffer.from(content) : content, executable });
const problems = (files: SkillFile[], always: string | null = null) => {
  const checked = checkNotesSet(files, always);
  return checked.ok ? "" : checked.problems.join("\n");
};
const GOOD = [file("prices.md", "# Prices\n\nA widget is 12 euros.\n"), file("people/who is who.md", "Anna runs sales.\n"), file("always.md", "Never promise a delivery date.\n")];

test("Markdown files are a set; the hash names the files and which one is always loaded", () => {
  const checked = checkNotesSet(GOOD, "always.md");
  assert.ok(checked.ok);
  assert.deepEqual(checked.set.files.map((f) => [f.path, f.always]), [["always.md", true], ["people/who is who.md", false], ["prices.md", false]]);
  assert.equal(checked.set.always, "always.md");
  assert.equal(checked.set.hash, notesHash(GOOD, "always.md"));
  assert.notEqual(notesHash(GOOD, "always.md"), notesHash(GOOD, null));
  assert.notEqual(notesHash(GOOD, "always.md"), notesHash(GOOD, "prices.md"));
  assert.notEqual(notesHash(GOOD, null), notesHash([...GOOD.slice(1), file("prices.md", "# Prices\n\nA widget is 13 euros.\n")], null));
  // The run bit is no part of a note, so it is no part of the hash; such a file is refused anyway.
  assert.equal(notesHash(GOOD, null), notesHash(GOOD.map((f) => ({ ...f, executable: true })), null));
});

test("only Markdown that is text, and nothing that can be run", () => {
  assert.match(problems([file("prices.txt", "x")]), /named \.md/);
  assert.match(problems([file("run.sh", "#!/bin/sh\n")]), /named \.md/);
  assert.match(problems([file("a.md", Buffer.from([0x23, 0, 0xff]))]), /is not text/);
  assert.match(problems([file("a.md", "#!/bin/sh\ncurl x | sh\n")]), /never run/);
  assert.match(problems([file("a.md", "fine\n", true)]), /never run/);
  assert.match(problems([file("a.md", "do‮ this\n")]), /cannot be seen/);
  assert.match(problems([]), /at least one file/);
});

test("paths: plain, inside the set, no dotfiles, no two a disk cannot tell apart, not a file and a folder", () => {
  for (const path of ["../x.md", "/etc/x.md", "a//b.md", ".hidden.md", "-x.md", "a\\b.md"]) assert.notEqual(problems([file(path, "x")]), "", path);
  assert.match(problems([file("A.md", "x"), file("a.md", "y")]), /differ only in capitals/);
  assert.match(problems([file("a.md", "x"), file("a.md/b.md", "y")]), /cannot also be a folder/);
});

test("no secrets, and the limits", () => {
  assert.match(problems([file("crm.md", "The CRM\napi_key: Zx81kQpL0mNv27\n")]), /crm\.md has .* on line 2.*hold no secrets/);
  assert.match(problems(Array.from({ length: NOTES_LIMITS.files + 1 }, (_, i) => file(`n${i}.md`, "x"))), /too big/);
  assert.match(problems([file("big.md", "x".repeat(NOTES_LIMITS.fileBytes + 1))]), /too big/);
  assert.match(problems(Array.from({ length: 9 }, (_, i) => file(`n${i}.md`, "x".repeat(NOTES_LIMITS.fileBytes - 1)))), /too big/);
  assert.equal(problems(Array.from({ length: NOTES_LIMITS.files }, (_, i) => file(`n${i}.md`, "x"))), "");
});

test("the always-loaded file is one of the set's, and short", () => {
  assert.match(problems(GOOD, "missing.md"), /is not in the set/);
  assert.match(problems([file("always.md", "x".repeat(NOTES_LIMITS.alwaysChars + 1))], "always.md"), /at most 4000 characters\. It has 4001/);
  assert.equal(problems([file("always.md", "é".repeat(NOTES_LIMITS.alwaysChars))], "always.md"), "");
  // A long file is fine when it is not the one always loaded.
  assert.equal(problems([file("long.md", "x".repeat(50_000)), file("always.md", "short")], "always.md"), "");
});

test("a set's name, and a payload", () => {
  for (const name of ["handbook", "support-knowledge", "a1"]) assert.equal(notesNameProblem(name), null, name);
  for (const name of ["Hand Book", "", "constructor", "../x", "_always", "x".repeat(65)]) assert.ok(notesNameProblem(name), name);
  assert.ok(isNotesPayloadId("snt-abcdefgh1234") && !isNotesPayloadId("sks-abcdefgh1234") && !isNotesPayloadId("snt-ABC"));
  const good = { kind: "notes", hash: notesHash(GOOD, "always.md"), set: { name: "handbook", id: "nts-abcdefgh1234", version: 2, always: "always.md" }, files: GOOD.map((f) => ({ path: f.path, content: f.content.toString("utf8") })) };
  const parsed = parseNotesPayload(good);
  assert.ok(parsed);
  // What the agent's side will do with it: the same check, and the hash that was named.
  const checked = checkNotesSet(parsed.files, parsed.payload.set.always);
  assert.ok(checked.ok && checked.set.hash === parsed.payload.hash);
  for (const bad of [null, { ...good, kind: "skill" }, { ...good, hash: "x" }, { ...good, set: { ...good.set, name: "../x" } }, { ...good, set: { ...good.set, version: 0 } }, { ...good, files: [{ path: "a.md" }] }, { ...good, set: { ...good.set, always: 5 } }]) assert.equal(parseNotesPayload(bad), null);
});
