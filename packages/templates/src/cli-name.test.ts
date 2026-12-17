import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./cli-runbook.js";
import { notesHash } from "./notes-directory.js";
import { hashSkillFiles } from "./skill-files.js";

const run = async (argv: string[]) => {
  const err: string[] = [];
  const code = await main(argv, () => undefined, (line) => err.push(line));
  return { code, err: err.join("\n") };
};

test("--name: a payload with the named hash and another name is refused before anything is written, for notes and for a skill", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-name-"));
  // A set's hash is over its files and the always-loaded file, not its name: the same hash under another name.
  const notes = [{ path: "index.md", content: "# Handbook\n" }];
  const hash = notesHash(notes.map((f) => ({ path: f.path, content: Buffer.from(f.content), executable: false })), "index.md");
  const file = join(dir, "notes.json");
  writeFileSync(file, JSON.stringify({ kind: "notes", hash, set: { name: "legal-policy", id: "nts-abcdefgh12345678", version: 1, always: "index.md" }, files: notes }));
  const swapped = await run(["notes", file, "--hash", hash, "--as", "snt-abcdefgh12345678", "--name", "handbook", "--check", "--public"]);
  assert.deepEqual([swapped.code, /the set's name is different\). Nothing was written/.test(swapped.err)], [3, true]);

  const md = "---\nname: other-skill\ndescription: A skill.\n---\n\nWrite plainly.\n";
  const skillHash = hashSkillFiles([{ path: "SKILL.md", content: Buffer.from(md), executable: false }]);
  const skill = join(dir, "skill.json");
  writeFileSync(skill, JSON.stringify({ kind: "skill", hash: skillHash, skill: { name: "other-skill", id: "skl-abcdefgh12345678", version: 1, enabled: true }, files: [{ path: "SKILL.md", executable: false, content: md, encoding: "utf8" }] }));
  const other = await run(["skill", skill, "--hash", skillHash, "--as", "sks-abcdefgh12345678", "--name", "house-style", "--check", "--json", "--public"]);
  assert.deepEqual([other.code, /its name is different\). Nothing was written/.test(other.err)], [3, true]);
});
