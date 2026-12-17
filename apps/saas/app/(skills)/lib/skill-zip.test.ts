import assert from "node:assert/strict";
import { test } from "node:test";
import { strToU8, zipSync, type Zippable } from "fflate";
import { SKILL_LIMITS } from "@controlclaw/templates/skill-names";
import { unzipSkill } from "./skill-zip";

const MD = "---\nname: house-style\ndescription: Writes plainly.\n---\n\nWrite plainly.\n";
const zip = (files: Zippable) => Buffer.from(zipSync(files));
const paths = (z: Buffer) => {
  const out = unzipSkill(z);
  assert.ok(out.ok, out.ok ? "" : out.problems.join("; "));
  return out.files.map((f) => f.path).sort();
};
const problem = (z: Buffer) => {
  const out = unzipSkill(z);
  assert.ok(!out.ok, "the zip was taken");
  return out.problems.join("; ");
};

/** Rewrites every entry of the zip's list (central directory) with `change`, which gets the entry's offset. */
function patchEntries(z: Buffer, change: (z: Buffer, at: number) => void): Buffer {
  const out = Buffer.from(z);
  for (let at = 0; at + 4 <= out.length; at++) if (out.readUInt32LE(at) === 0x02014b50) change(out, at);
  return out;
}

test("a zip of a folder: the folder around everything is removed, and the run bit is kept", () => {
  const out = unzipSkill(zip({ "house-style/SKILL.md": strToU8(MD), "house-style/scripts/run.sh": [strToU8("#!/bin/bash\n"), { os: 3, attrs: (0o100755 << 16) >>> 0 }], "house-style/ref/more.md": strToU8("More.\n") }));
  assert.ok(out.ok);
  assert.deepEqual(out.files.map((f) => f.path).sort(), ["SKILL.md", "ref/more.md", "scripts/run.sh"]);
  assert.equal(out.files.find((f) => f.path === "scripts/run.sh")?.executable, true);
  assert.equal(out.files.find((f) => f.path === "SKILL.md")?.executable, false);
  assert.equal(out.files.find((f) => f.path === "SKILL.md")?.content.toString("utf8"), MD);
});

test("a zip with the files at the top is taken as it is; what a Mac adds is left out and named", () => {
  const out = unzipSkill(zip({ "SKILL.md": strToU8(MD), "docs/a.md": strToU8("a"), "__MACOSX/._SKILL.md": strToU8("x"), ".DS_Store": strToU8("x"), "docs/.DS_Store": strToU8("x") }));
  assert.ok(out.ok);
  assert.deepEqual(out.files.map((f) => f.path).sort(), ["SKILL.md", "docs/a.md"]);
  assert.deepEqual(out.dropped.sort(), [".DS_Store", "__MACOSX/._SKILL.md", "docs/.DS_Store"]);
});

test("a path that leads out of the folder is handed on as it is, for the one check to refuse", () => {
  // The reader never writes a file, so there is nothing to escape from here; the path must not be cleaned into a good one either.
  assert.deepEqual(paths(zip({ "SKILL.md": strToU8(MD), "../../etc/cron.d/x": strToU8("x") })), ["../../etc/cron.d/x", "SKILL.md"]);
  assert.deepEqual(paths(zip({ "SKILL.md": strToU8(MD), "/abs.txt": strToU8("x") })), ["/abs.txt", "SKILL.md"]);
});

test("a link is refused", () => {
  assert.match(problem(zip({ "SKILL.md": strToU8(MD), evil: [strToU8("/etc/passwd"), { os: 3, attrs: (0o120777 << 16) >>> 0 }] })), /is a link/);
});

test("too many files, or a file too large, is refused from the zip's own list", () => {
  const many: Zippable = { "SKILL.md": strToU8(MD) };
  for (let i = 0; i < SKILL_LIMITS.files; i++) many[`f${i}.txt`] = strToU8("x");
  assert.match(problem(zip(many)), /more than a skill may be/);
  assert.match(problem(zip({ "SKILL.md": strToU8(MD), "big.txt": new Uint8Array(SKILL_LIMITS.fileBytes + 1) })), /more than a skill may be/);
  const total: Zippable = { "SKILL.md": strToU8(MD) };
  for (let i = 0; i < 5; i++) total[`f${i}.bin`] = new Uint8Array(SKILL_LIMITS.fileBytes - 1);
  assert.match(problem(zip(total)), /more than a skill may be/);
});

test("a size bomb: a zip whose list lies about the size is stopped while it unpacks", () => {
  // 20 MB of zeros is a few kilobytes packed. The list is rewritten to say each file is 10 bytes.
  const bomb = patchEntries(zip({ "SKILL.md": strToU8(MD), "bomb.bin": new Uint8Array(20 * 1024 * 1024) }), (z, at) => z.writeUInt32LE(10, at + 24));
  assert.ok(bomb.length < 100_000);
  assert.match(problem(bomb), /unpacks to more than a skill may be/);
  // The same for a file the list says is empty, and for one stored without packing.
  assert.match(problem(patchEntries(zip({ "SKILL.md": strToU8(MD), "bomb.bin": new Uint8Array(20 * 1024 * 1024) }), (z, at) => z.writeUInt32LE(0, at + 24))), /unpacks to more than a skill may be/);
  const stored = patchEntries(zip({ "SKILL.md": strToU8(MD), "big.bin": [new Uint8Array(SKILL_LIMITS.fileBytes + 1), { level: 0 }] }), (z, at) => z.writeUInt32LE(10, at + 24));
  assert.match(problem(stored), /unpacks to more than a skill may be/);
});

test("a password, zip64, and what is not a zip", () => {
  assert.match(problem(patchEntries(zip({ "SKILL.md": strToU8(MD) }), (z, at) => z.writeUInt16LE(z.readUInt16LE(at + 8) | 1, at + 8))), /password/);
  assert.match(problem(patchEntries(zip({ "SKILL.md": strToU8(MD) }), (z, at) => z.writeUInt32LE(0xffffffff, at + 24))), /zip64/);
  assert.match(problem(Buffer.from("just some text, not a zip at all")), /isn’t a zip/);
  assert.match(problem(Buffer.alloc(3)), /isn’t a zip/);
  assert.match(problem(zip({ "only/": new Uint8Array(0) })), /no files/);
  const whole = zip({ "SKILL.md": strToU8(MD) });
  assert.match(problem(whole.subarray(0, whole.length - 30)), /isn’t a zip|damaged/);
  // An entry that says it starts past the end of the file.
  assert.match(problem(patchEntries(whole, (z, at) => z.writeUInt32LE(z.length + 100, at + 42))), /damaged/);
  assert.match(problem(Buffer.alloc(3 * 1024 * 1024)), /larger than 2 MB/);
});

test("an entry whose bytes are not the ones that were packed is refused by its checksum", () => {
  const good = zip({ "SKILL.md": strToU8(MD), "note.txt": [strToU8("stored as it is, not packed"), { level: 0 }] });
  assert.deepEqual(paths(good), ["SKILL.md", "note.txt"]);
  // One byte of the stored file changed after the zip was made.
  const at = good.indexOf("stored as it is");
  const changed = Buffer.from(good);
  changed[at] = 0x53;
  assert.match(problem(changed), /checksum is wrong/);
  assert.match(problem(patchEntries(good, (z, entry) => z.writeUInt32LE((z.readUInt32LE(entry + 16) ^ 1) >>> 0, entry + 16))), /checksum is wrong/);
});
