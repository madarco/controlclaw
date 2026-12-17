import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { SKILL_LIMITS } from "@controlclaw/templates/skill-names";
import { ImportFetchError, importFetch, importUrl, publicLookup, type ImportTransport } from "./skill-import-fetch";
import { readTarFolder, TAR_UNPACKED_BYTES } from "./skill-import-tar";
import { tarball } from "./skill-import-testing";
import { lookupImportInputSchema, parseImportReference } from "./skill-import.schema";

/** Importing a skill: what the server will fetch, and what it takes out of an archive (docs/features/skills.md, "Importing"). */

const MD = "---\nname: house-style\ndescription: Writes plainly.\n---\n\nWrite plainly.\n";
const TOP = "repo-0123456789abcdef0123456789abcdef01234567/";
const ok = (body: string | Buffer, headers: Record<string, string> = {}): ImportTransport => async () => ({ status: 200, headers, body: Buffer.isBuffer(body) ? body : Buffer.from(body) });

test("only three hosts, only https on the usual port, and never an address with a user in it", () => {
  for (const good of ["https://clawhub.ai/api/v1/skills/github?ownerHandle=steipete", "https://api.github.com/repos/o/r/commits/main", "https://codeload.github.com/o/r/tar.gz/abc"]) assert.equal(importUrl(good).href, good);
  for (const bad of [
    "http://clawhub.ai/x",
    "https://clawhub.ai:8443/x",
    "https://user:pass@clawhub.ai/x",
    "https://github.com/o/r/archive/main.tar.gz",
    "https://raw.githubusercontent.com/o/r/main/SKILL.md",
    "https://clawhub.ai.evil.example/x",
    "https://evil.example/clawhub.ai",
    "https://169.254.169.254/latest/meta-data",
    "https://localhost/x",
    "ftp://clawhub.ai/x",
    "file:///etc/passwd",
    "not an address",
  ])
    assert.throws(() => importUrl(bad), ImportFetchError, bad);
});

test("a redirect is never followed, and any answer but 200 is an error", async () => {
  let calls = 0;
  const redirect: ImportTransport = async () => {
    calls++;
    return { status: 302, headers: { location: "https://169.254.169.254/latest/meta-data" }, body: Buffer.alloc(0) };
  };
  await assert.rejects(importFetch("https://clawhub.ai/api/v1/download?slug=x", { maxBytes: 100, accept: "*/*" }, redirect), /redirect, which an import does not follow/);
  assert.equal(calls, 1);
  for (const status of [301, 307, 404, 500]) await assert.rejects(importFetch("https://clawhub.ai/x", { maxBytes: 100, accept: "*/*" }, async () => ({ status, headers: {}, body: Buffer.alloc(0) })), ImportFetchError);
});

test("no credential is sent, and an answer past the limit is refused whatever the transport gave", async () => {
  let seen: Record<string, string> = {};
  await importFetch("https://api.github.com/repos/o/r/commits/main", { maxBytes: 100, accept: "application/vnd.github.sha" }, async (request) => {
    seen = request.headers;
    return { status: 200, headers: {}, body: Buffer.from("x") };
  });
  assert.deepEqual(Object.keys(seen).sort(), ["accept", "user-agent"]);
  await assert.rejects(importFetch("https://clawhub.ai/x", { maxBytes: 10, accept: "*/*" }, ok("x".repeat(11))), /larger than an import may be/);
});

test("a name that resolves to an address that is not public is not connected to, also when only one of its addresses is", async () => {
  const resolved = (addresses: Array<{ address: string; family: number }>) =>
    new Promise<string>((resolve) => publicLookup(((_host: string, _options: unknown, callback: (error: Error | null, list: unknown) => void) => callback(null, addresses)) as never)("clawhub.ai", {}, (error, address) => resolve(error ? `refused: ${error.code}` : String(address))));
  assert.equal(await resolved([{ address: "76.76.21.21", family: 4 }]), "76.76.21.21");
  for (const inside of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "192.168.1.1", "100.64.0.1", "::1", "fd00::1", "::ffff:10.0.0.1"]) {
    assert.equal(await resolved([{ address: inside, family: inside.includes(":") ? 6 : 4 }]), "refused: EPRIVATE", inside);
    assert.equal(await resolved([{ address: "76.76.21.21", family: 4 }, { address: inside, family: inside.includes(":") ? 6 : 4 }]), "refused: EPRIVATE", `mixed with ${inside}`);
  }
});

test("the parts a person gives are held to patterns that cannot change the address", () => {
  const good = (input: unknown) => assert.ok(lookupImportInputSchema.safeParse(input).success, JSON.stringify(input));
  const bad = (input: unknown) => assert.ok(!lookupImportInputSchema.safeParse(input).success, JSON.stringify(input));
  good({ source: "clawhub", owner: "steipete", slug: "github" });
  good({ source: "clawhub", owner: "steipete", slug: "github", version: "1.0.0-beta.1" });
  good({ source: "github", owner: "anthropics", repo: "skills", ref: "release/2", path: "skills/brand-guidelines" });
  good({ source: "github", owner: "o", repo: "r" });
  for (const owner of ["", "..", ".", "a/b", "a?b", "a#b", "a b", "a%2Fb", "a@evil.example", "a\\b"]) bad({ source: "clawhub", owner, slug: "x" });
  for (const slug of ["../x", "x/../../y", "x?ownerHandle=other", "x&version=1"]) bad({ source: "clawhub", owner: "o", slug });
  for (const version of ["1.0.0&ownerHandle=other", "../1", "1 0"]) bad({ source: "clawhub", owner: "o", slug: "s", version });
  for (const ref of ["../main", "a/../b", "main?x=1", "a b", "/main", "main/", "a//b"]) bad({ source: "github", owner: "o", repo: "r", ref });
  for (const path of ["../etc", "a/../b", "/abs", "a//b", "a/./b", "a?b"]) bad({ source: "github", owner: "o", repo: "r", path });
  bad({ source: "gitlab", owner: "o", repo: "r" });
  bad({ source: "url", url: "https://example.com/skill.zip" });
});

test("a pasted address is only read into parts, and an address of any other host is not read at all", () => {
  assert.deepEqual(parseImportReference("steipete/github"), { source: "clawhub", owner: "steipete", slug: "github" });
  assert.deepEqual(parseImportReference("@steipete/github@1.0.0"), { source: "clawhub", owner: "steipete", slug: "github", version: "1.0.0" });
  assert.deepEqual(parseImportReference("https://clawhub.ai/steipete/skills/github"), { source: "clawhub", owner: "steipete", slug: "github" });
  assert.deepEqual(parseImportReference("https://github.com/anthropics/skills/tree/main/skills/brand-guidelines"), { source: "github", owner: "anthropics", repo: "skills", ref: "main", path: "skills/brand-guidelines" });
  assert.deepEqual(parseImportReference("https://github.com/anthropics/skills/blob/main/skills/brand-guidelines/SKILL.md"), { source: "github", owner: "anthropics", repo: "skills", ref: "main", path: "skills/brand-guidelines" });
  // The SKILL.md at the top of a repository: the folder is the top.
  assert.deepEqual(parseImportReference("https://github.com/o/r/blob/main/SKILL.md"), { source: "github", owner: "o", repo: "r", ref: "main" });
  assert.deepEqual(parseImportReference("https://github.com/anthropics/skills.git"), { source: "github", owner: "anthropics", repo: "skills" });
  assert.deepEqual(parseImportReference("git:owner/repo@v2"), { source: "github", owner: "owner", repo: "repo", ref: "v2" });
  for (const other of ["https://gitlab.com/o/r", "https://example.com/skill.zip", "https://169.254.169.254/x", "", "just words"]) assert.equal(parseImportReference(other), null, other);
  // What a paste gives still has to pass the patterns.
  assert.ok(!lookupImportInputSchema.safeParse(parseImportReference("https://github.com/o/r/tree/main/a/../../etc")).success);
});

test("a folder of a repository's archive: the top folder is taken off, only that folder is kept, the run bit is read", () => {
  const read = readTarFolder(
    tarball([
      { path: "pax_global_header", type: "g", content: "52 comment=0123456789abcdef0123456789abcdef01234567\n" },
      { path: TOP, type: "5" },
      { path: `${TOP}README.md`, content: "The repository." },
      { path: `${TOP}LICENSE`, content: "MIT" },
      { path: `${TOP}skills/house-style/SKILL.md`, content: MD, mtime: 1_791_500_000 },
      { path: `${TOP}skills/house-style/scripts/run.sh`, content: "#!/bin/bash\n", mode: 0o755 },
      { path: `${TOP}skills/other/SKILL.md`, content: "other" },
      { path: `${TOP}skills/house-style-2/SKILL.md`, content: "a folder whose name only starts the same" },
    ]),
    "skills/house-style",
  );
  assert.ok(read.ok, read.ok ? "" : read.problems.join("; "));
  assert.deepEqual(read.files.map((f) => [f.path, f.executable]), [["SKILL.md", false], ["scripts/run.sh", true]]);
  assert.deepEqual([read.rootLicence?.path, read.links, read.newest?.toISOString()], ["LICENSE", [], new Date(1_791_500_000_000).toISOString()]);
  const whole = readTarFolder(tarball([{ path: `${TOP}SKILL.md`, content: MD }]), "");
  assert.deepEqual(whole.ok && whole.files.map((f) => f.path), ["SKILL.md"]);
  assert.match((readTarFolder(tarball([{ path: `${TOP}SKILL.md`, content: MD }]), "skills/none") as { problems: string[] }).problems[0]!, /no files under skills\/none\//);
});

test("links are never followed, a long name is read, and submodules and LFS are only reported", () => {
  const long = `skills/house-style/${"a".repeat(120)}.md`;
  const read = readTarFolder(
    tarball([
      { path: `${TOP}.gitmodules`, content: '[submodule "vendor"]\n\tpath = skills/house-style/vendor\n\turl = https://example.com/x.git\n[submodule "far"]\n\tpath = elsewhere/x\n' },
      { path: `${TOP}skills/house-style/SKILL.md`, content: MD },
      { path: `${TOP}skills/house-style/passwd`, type: "2", linkTo: "/etc/passwd" },
      { path: `${TOP}skills/house-style/hard`, type: "1", linkTo: `${TOP}README.md` },
      { path: "PaxHeader/long", type: "x", content: `${String(`path=${TOP}${long}\n`.length + 4).padStart(3, "0")} path=${TOP}${long}\n` },
      { path: `${TOP}skills/house-style/short`, content: "long name" },
    ]),
    "skills/house-style",
  );
  assert.ok(read.ok, read.ok ? "" : read.problems.join("; "));
  assert.deepEqual(read.links.sort(), ["hard", "passwd"]);
  assert.deepEqual(read.submodules, ["vendor"]);
  assert.ok(read.files.some((f) => f.path === long.slice("skills/house-style/".length)));
  assert.ok(!read.files.some((f) => f.path === "passwd" || f.path === "hard"));
});

test("hostile archives: a path that climbs, a bomb, too many or too large files, and what is not a tar", () => {
  const problem = (archive: Buffer, folder = "") => {
    const read = readTarFolder(archive, folder);
    assert.ok(!read.ok, "the archive was taken");
    return read.problems.join("; ");
  };
  for (const path of [`${TOP}../../etc/cron.d/x`, `${TOP}skills/../../x`, `${TOP}/etc/passwd`, `${TOP}a\\b`, `${TOP}a\u0001b`]) assert.match(problem(tarball([{ path, content: "x" }])), /leaves its folder/, path);
  // A gzip that unpacks to more than is ever read: stopped by the limit, not by memory.
  assert.match(problem(gzipSync(Buffer.alloc(TAR_UNPACKED_BYTES + 1024 * 1024))), /unpacks to more than 30 MB/);
  assert.match(problem(tarball([{ path: `${TOP}SKILL.md`, content: MD }, { path: `${TOP}big.bin`, content: Buffer.alloc(SKILL_LIMITS.fileBytes + 1) }])), /more than a skill may be/);
  assert.match(problem(tarball(Array.from({ length: SKILL_LIMITS.files + 1 }, (_, i) => ({ path: `${TOP}f${i}.md`, content: "x" })))), /more than a skill may be/);
  assert.match(problem(tarball(Array.from({ length: 5 }, (_, i) => ({ path: `${TOP}f${i}.bin`, content: Buffer.alloc(250 * 1024) })))), /more than a skill may be/);
  // Files outside the folder that was asked for do not count against the skill's limits: a large repository can hold a small skill.
  const beside = readTarFolder(tarball([{ path: `${TOP}skills/x/SKILL.md`, content: MD }, ...Array.from({ length: 150 }, (_, i) => ({ path: `${TOP}docs/f${i}.md`, content: "x" })), { path: `${TOP}assets/big.bin`, content: Buffer.alloc(2 * 1024 * 1024) }]), "skills/x");
  assert.deepEqual(beside.ok && beside.files.map((f) => f.path), ["SKILL.md"]);
  assert.match(problem(Buffer.from("not an archive")), /couldn’t be read/);
  assert.match(problem(gzipSync(Buffer.concat([Buffer.from(`${TOP}SKILL.md`.padEnd(124, "\0") + "00000001000\0", "utf8"), Buffer.alloc(400)]))), /could not be read|cut short|no files/);
});
