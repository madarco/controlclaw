import "server-only";
import { createHash } from "node:crypto";
import { and, count, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { skillScripts, type SkillFile } from "@controlclaw/templates/skill-files";
import { cuid, db } from "@/lib/db";
import { orgSkill, orgSkillVersion, skillImportPreview, type SkillSource, type StoredSkillFile } from "@/lib/db/schema/skills";
import type { MemberRole } from "@/lib/permissions";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { checkedView, checkFiles, sourceView, storeSkillFiles, toData, withinRate, withoutBom, TOO_FAST } from "./org-skills.server";
import type { SkillSaved } from "./org-skills.schema";
import { ImportFetchError, importFetch, type ImportTransport } from "./skill-import-fetch";
import { readTarFolder } from "./skill-import-tar";
import type { ImportFileHash, ImportPreview, LookupImportInput } from "./skill-import.schema";
import { unzipSkill } from "./skill-zip";

/**
 * Importing a skill from ClawHub or from a GitHub repository (docs/features/skills.md, "Importing").
 *
 * Two steps. **Look it up** fetches one exact version or commit, checks it like any upload, and
 * answers with every file for a person to read; the files are kept for half an hour. **Save** stores
 * what was kept, as a version of an organization skill, and fetches nothing: what is saved is what
 * was read. An import installs nothing and nothing follows the source afterwards.
 *
 * What is fetched, and from where, is this file's to decide and nobody else's: every address is
 * built here from parts the input schema holds to a pattern, on three fixed hosts
 * (`skill-import-fetch.ts`).
 */

type Actor = { userId: string; organizationId: string; memberRole: MemberRole };
type Deps = { transport?: ImportTransport; now?: Date };

/** Look-ups an organization may make in an hour. Each one is one or two fetches from the source. */
export const IMPORTS_PER_HOUR = 10;
/** How long Save takes a preview. */
export const IMPORT_PREVIEW_MINUTES = 30;
const JSON_BYTES = 1024 * 1024;
/** A ClawHub zip: what an upload may be. A skill is at most 1 MB. */
const ZIP_BYTES = 2 * 1024 * 1024;
/** A repository at one commit. Only one folder of it is kept; the rest is read past. */
const TARBALL_BYTES = 25 * 1024 * 1024;

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const part = encodeURIComponent;
const str = (value: unknown): string | null => (typeof value === "string" && value.length <= 300 ? value : null);
const obj = (value: unknown): Record<string, unknown> | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
const isoOf = (ms: unknown): string | null => (typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);

class ImportProblem extends Error {}
const NOT_UNDERSTOOD = "ClawHub sent a response this version of ControlClaw doesn’t understand. Nothing was imported. You can download the skill there and use Upload.";

/**
 * Words ClawHub may use for a release it holds back. Its statuses are not documented, so this goes
 * by the word: anything that reads as blocked, held, quarantined, malicious, removed or rejected.
 */
const HELD = /block|held|hold|quarantin|malicious|remov|reject|banned|suspend/i;

function fetchWords(error: unknown, host: "ClawHub" | "GitHub"): string {
  if (!(error instanceof ImportFetchError)) throw error;
  if (host === "GitHub" && (error.status === 403 || error.status === 429) && error.headers["x-ratelimit-remaining"] === "0")
    return "GitHub limits how many look-ups ControlClaw can make each hour without an account. That limit is used up for now. Try again in an hour, or download the folder from GitHub and use Upload.";
  if (error.status === 404 || error.status === 422) return host === "GitHub" ? "GitHub has no such public repository, or no such branch, tag or commit in it. A private repository can’t be imported: download it and use Upload." : "ClawHub has no such skill, or no such version of it.";
  if (error.status === 409) return "More than one publisher on ClawHub has a skill of that name. Give the publisher too.";
  if (error.status === 429) return `${host} is asking ControlClaw to slow down. Try again in a few minutes.`;
  if (error.kind === "limit") return `${host}'s answer was larger or slower than an import allows. Nothing was imported.`;
  return `${host} could not be read just now (${error.message}). Nothing was imported.`;
}

async function json(address: string, host: "ClawHub" | "GitHub", transport?: ImportTransport): Promise<Record<string, unknown>> {
  let body: Buffer;
  try {
    body = (await importFetch(address, { maxBytes: JSON_BYTES, accept: "application/json" }, transport)).body;
  } catch (error) {
    throw new ImportProblem(fetchWords(error, host));
  }
  try {
    const parsed = obj(JSON.parse(body.toString("utf8")));
    if (parsed) return parsed;
  } catch {
    /* said just below */
  }
  throw new ImportProblem(NOT_UNDERSTOOD);
}

type Unfetched<T> = T extends unknown ? Omit<T, "fetchedAt" | "fetchedByUserId"> : never;
type Fetched = { files: SkillFile[]; source: Unfetched<SkillSource>; leftOut: string[]; warnings: string[]; clawhub: Extract<ImportPreview, { ok: true }>["clawhub"] };

/** One version of one ClawHub skill: its facts, its zip, and the zip held against the hashes ClawHub lists. */
async function fromClawhub(input: Extract<LookupImportInput, { source: "clawhub" }>, transport?: ImportTransport): Promise<Fetched> {
  const owner = `ownerHandle=${part(input.owner)}`;
  const base = `https://clawhub.ai/api/v1/skills/${part(input.slug)}`;
  const skill = await json(`${base}?${owner}`, "ClawHub", transport);
  const latest = str(obj(skill.latestVersion)?.version);
  const version = input.version ?? latest;
  if (!version || !/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/.test(version)) throw new ImportProblem(NOT_UNDERSTOOD);
  const answer = await json(`${base}/versions/${part(version)}?${owner}`, "ClawHub", transport);
  const facts = obj(answer.version);
  const listed = Array.isArray(facts?.files) ? facts.files.map(obj) : null;
  if (!facts || str(facts.version) !== version || !listed || !listed.length || listed.some((f) => !f || !str(f.path) || !/^[a-f0-9]{64}$/.test(str(f.sha256) ?? ""))) throw new ImportProblem(NOT_UNDERSTOOD);
  const security = obj(facts.security);
  const scanners = Object.entries(obj(security?.scanners) ?? {}).flatMap(([name, value]) => {
    const scanner = obj(value);
    const verdict = str(scanner?.verdict) ?? str(scanner?.normalizedStatus) ?? str(scanner?.status) ?? str(scanner?.recommendation);
    return scanner && verdict && /^[A-Za-z0-9_-]{1,40}$/.test(name) ? [{ name, verdict: verdict.slice(0, 40) }] : [];
  });
  const status = str(security?.status)?.slice(0, 40) ?? null;
  // Held back by ClawHub, by the release's own status, any scanner's word, or the skill's moderation: not imported.
  // Of the skill's moderation only what is a status: a flag that is set (`isBlocked: true`), and the
  // short word under a key that names a status. Free text there ("no malicious behaviour found") is not read.
  const moderation = Object.entries(obj(skill.moderation) ?? {}).flatMap(([key, value]) => (value === true ? [key] : typeof value === "string" && /^(status|state|verdict|action|decision)$/i.test(key) && /^[A-Za-z_-]{1,40}$/.test(value) ? [value] : []));
  const words = [status, ...scanners.map((s) => s.verdict), ...moderation].filter((w): w is string => !!w);
  const held = words.find((word) => HELD.test(word));
  if (held) throw new ImportProblem(`ClawHub marks this release as "${held.slice(0, 40)}". A release ClawHub holds back or blocks is not imported.`);

  let zip: Buffer;
  try {
    zip = (await importFetch(`https://clawhub.ai/api/v1/download?slug=${part(input.slug)}&version=${part(version)}&${owner}`, { maxBytes: ZIP_BYTES, accept: "application/zip" }, transport)).body;
  } catch (error) {
    throw new ImportProblem(fetchWords(error, "ClawHub"));
  }
  const unzipped = unzipSkill(zip);
  if (!unzipped.ok) throw new ImportProblem(unzipped.problems.join(" ").replace(/\bupload\b/g, "download").replace(/\bUpload one without\./, "It wasn’t imported."));
  // ClawHub puts a file of its own in every zip. It is the registry's, not the skill's.
  const files = unzipped.files.filter((f) => f.path !== "_meta.json").map(withoutBom);
  // The download must be exactly the files ClawHub lists for this version, each with the hash it gives.
  // (A listed file that is only a computer's own clutter, which is never part of a skill, is not looked for.)
  const clutter = new Set(unzipped.dropped);
  const want = new Map(listed.map((f) => [str(f!.path)!, str(f!.sha256)!] as const).filter(([path]) => !clutter.has(path)));
  const got = new Map(unzipped.files.filter((f) => f.path !== "_meta.json").map((f) => [f.path, sha256(f.content)]));
  const hashes: ImportFileHash[] = [...want].map(([path, hash]) => ({ path, sha256: hash, matches: got.get(path) === hash }));
  const wrong = hashes.filter((f) => !f.matches).map((f) => f.path);
  const extra = [...got.keys()].filter((path) => !want.has(path));
  if (wrong.length || extra.length)
    throw new ImportProblem(`What ClawHub sent is not what it lists for this version${wrong.length ? `: ${wrong.slice(0, 5).join(", ")} ${wrong.length === 1 ? "differs or is" : "differ or are"} missing` : ""}${extra.length ? `${wrong.length ? ";" : ":"} ${extra.slice(0, 5).join(", ")} ${extra.length === 1 ? "is" : "are"} not in its list` : ""}. Nothing was imported.`);
  const licence = str(facts.license)?.slice(0, 60) ?? null;
  return {
    files,
    source: { kind: "clawhub", owner: input.owner, slug: input.slug, version, publishedAt: isoOf(facts.createdAt), scan: { status, checkedAt: isoOf(security?.checkedAt) }, licence, archiveSha256: sha256(zip) },
    leftOut: [...(unzipped.files.some((f) => f.path === "_meta.json") ? ["_meta.json: ClawHub’s own record of the release, not part of the skill"] : []), ...unzipped.dropped.map((path) => `${path}: not part of a skill`)],
    warnings: [
      ...(status && status.toLowerCase() !== "clean" ? [`ClawHub's scan of this release says "${status}", not clean. Read the files with that in mind.`] : []),
      ...(!status ? ["ClawHub gives no scan result for this release."] : []),
      ...(input.version ? [] : [`No version was named, so this is ClawHub's latest: ${version}.`]),
    ],
    clawhub: { status, checkedAt: isoOf(security?.checkedAt), scanners, files: hashes },
  };
}

const LICENCE_FILE = /^(LICEN[CS]E|COPYING|NOTICE)(\.[A-Za-z0-9]{1,8})?$/i;
const LFS_POINTER = "version https://git-lfs.github.com/spec/v1";

/** One folder of one GitHub repository at one commit: the commit is looked up first, then its archive. No git is run. */
async function fromGithub(input: Extract<LookupImportInput, { source: "github" }>, transport?: ImportTransport): Promise<Fetched> {
  const ref = input.ref ?? "HEAD";
  const path = input.path ?? "";
  let commit: string;
  try {
    commit = (await importFetch(`https://api.github.com/repos/${part(input.owner)}/${part(input.repo)}/commits/${part(ref)}`, { maxBytes: 4096, accept: "application/vnd.github.sha" }, transport)).body.toString("utf8").trim();
  } catch (error) {
    throw new ImportProblem(fetchWords(error, "GitHub"));
  }
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new ImportProblem("GitHub sent a response this version of ControlClaw doesn’t understand. Nothing was imported.");
  let tarball: Buffer;
  try {
    tarball = (await importFetch(`https://codeload.github.com/${part(input.owner)}/${part(input.repo)}/tar.gz/${commit}`, { maxBytes: TARBALL_BYTES, accept: "application/gzip", timeoutMs: 30_000 }, transport)).body;
  } catch (error) {
    throw new ImportProblem(error instanceof ImportFetchError && error.kind === "limit" ? `The repository is larger than ${TARBALL_BYTES / (1024 * 1024)} MB at that commit, or too slow to fetch. Download the skill's folder from GitHub and use Upload.` : fetchWords(error, "GitHub"));
  }
  const read = readTarFolder(tarball, path);
  if (!read.ok) throw new ImportProblem(read.problems.join(" "));
  const files = read.files.map(withoutBom);
  const warnings: string[] = [];
  const pointers = files.filter((f) => f.content.subarray(0, LFS_POINTER.length).toString("utf8") === LFS_POINTER).map((f) => f.path);
  if (pointers.length) warnings.push(`${pointers.slice(0, 5).join(", ")}: ${pointers.length === 1 ? "this is a Git LFS pointer, not the file" : "these are Git LFS pointers, not the files"}. An import does not fetch LFS files.`);
  if (read.submodules.length) warnings.push(`This folder has ${read.submodules.length === 1 ? "a submodule" : "submodules"} (${read.submodules.slice(0, 5).join(", ")}), which an import does not fetch: ${read.submodules.length === 1 ? "it is" : "they are"} not in the skill.`);
  if (ref !== commit) warnings.push(`${ref === "HEAD" ? "The default branch" : `"${ref}"`} is at commit ${commit.slice(0, 12)} now. ControlClaw imports that commit and ignores later changes.`);
  // The licence that covers the folder: its own file, or else the repository's, which is copied in so it travels with the skill.
  const own = files.find((f) => !f.path.includes("/") && LICENCE_FILE.test(f.path));
  let licence: string | null = own ? `${own.path} in the folder` : null;
  if (!own && read.rootLicence && path) {
    files.push({ path: "LICENSE.repository", content: read.rootLicence.content, executable: false });
    licence = `the repository's ${read.rootLicence.path}, copied in as LICENSE.repository`;
  }
  return {
    files,
    source: { kind: "github", owner: input.owner, repo: input.repo, ref, commit, path, commitDate: read.newest?.toISOString() ?? null, licence, archiveSha256: sha256(tarball) },
    leftOut: read.links.map((link) => `${link}: a link, which an import never follows`),
    warnings,
    clawhub: null,
  };
}

/** Text as it is shown; a file that is not text is listed without its bytes. */
const shown = (files: StoredSkillFile[]) => files.map((f) => (f.encoding === "base64" ? { ...f, content: "" } : f));

/**
 * Counts this look-up against the organization's hour and makes its row, in one transaction under
 * the directory's lock. Null when the hour is used up. Rows older than a day go here too.
 */
async function startLookup(actor: Actor, now: Date): Promise<string | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`org_skill_import:${actor.organizationId}`}))`);
    await tx.delete(skillImportPreview).where(lt(skillImportPreview.createdAt, new Date(now.getTime() - 24 * 3600_000)));
    const [{ total } = { total: 0 }] = await tx.select({ total: count() }).from(skillImportPreview).where(and(eq(skillImportPreview.organizationId, actor.organizationId), gt(skillImportPreview.createdAt, new Date(now.getTime() - 3600_000))));
    if (total >= IMPORTS_PER_HOUR) return null;
    const id = cuid();
    await tx.insert(skillImportPreview).values({ id, organizationId: actor.organizationId, createdByUserId: actor.userId, createdAt: now });
    return id;
  });
}

export async function lookupSkillImport(actor: Actor, input: LookupImportInput, deps: Deps = {}): Promise<ImportPreview> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can change the organization’s skills." });
  if (!(await withinRate(actor.organizationId))) return TOO_FAST;
  const now = deps.now ?? new Date();
  const id = await startLookup(actor, now);
  if (!id) return { ok: false, problems: [`Your organization has looked up ${IMPORTS_PER_HOUR} imports in the last hour, which is the most. Try again later, or download the skill and use Upload.`] };

  let fetched: Fetched;
  try {
    fetched = input.source === "clawhub" ? await fromClawhub(input, deps.transport) : await fromGithub(input, deps.transport);
  } catch (error) {
    if (error instanceof ImportProblem) return { ok: false, problems: [error.message] };
    throw error;
  }
  const source: SkillSource = { ...fetched.source, fetchedAt: now.toISOString(), fetchedByUserId: actor.userId } as SkillSource;
  const checked = checkFiles(actor.organizationId, fetched.files);
  const stored = toData([...fetched.files].sort((a, b) => a.path.localeCompare(b.path)));
  const runnable = [...new Set([...fetched.files.filter((f) => f.executable).map((f) => f.path), ...skillScripts(fetched.files)])].sort();
  const warnings = [...fetched.warnings, ...(fetched.source.licence ? [] : ["The source states no licence for this skill."])];
  // The organization's skill of that name, if it has one: what the import would be a new version of.
  const [have] = checked.ok
    ? await db
        .select({ id: orgSkill.id, version: orgSkillVersion.version, hash: orgSkillVersion.hash, files: orgSkillVersion.files })
        .from(orgSkill)
        .innerJoin(orgSkillVersion, eq(orgSkillVersion.id, orgSkill.currentVersionId))
        .where(and(eq(orgSkill.organizationId, actor.organizationId), eq(orgSkill.kind, "skill"), eq(orgSkill.name, checked.skill.name), isNull(orgSkill.deletedAt)))
        .limit(1)
    : [];
  const same = !!have && checked.ok && have.hash === checked.skill.hash;
  // Kept for Save only when it could be saved: it passed the checks and is not what the organization already has.
  const savable = checked.ok && !same;
  if (savable) await db.update(skillImportPreview).set({ hash: checked.skill.hash, files: stored, source }).where(eq(skillImportPreview.id, id));
  return {
    ok: true,
    id: savable ? id : null,
    hash: checked.ok ? checked.skill.hash : null,
    expiresAt: savable ? new Date(now.getTime() + IMPORT_PREVIEW_MINUTES * 60_000).toISOString() : null,
    source: sourceView(source, null)!,
    files: shown(stored),
    runnable,
    leftOut: fetched.leftOut,
    warnings: [...warnings, ...(same ? [`Your organization already has exactly these files, as version ${have!.version}. There is nothing to save.`] : [])],
    check: checked.ok ? { ok: true, skill: checkedView(checked.skill) } : checked,
    clawhub: fetched.clawhub,
    sizes: Object.fromEntries(fetched.files.map((f) => [f.path, f.content.length])),
    hashes: Object.fromEntries(fetched.files.map((f) => [f.path, sha256(f.content)])),
    // A file that is not text is never sent to the page, so the page cannot compare it: said here.
    binaryChanged: have ? stored.filter((f) => f.encoding === "base64" && have.files.find((old) => old.path === f.path)?.content !== f.content).map((f) => f.path).concat(have.files.filter((old) => old.encoding === "base64" && !stored.some((f) => f.path === old.path)).map((old) => old.path)) : [],
    existing: have ? { id: have.id, version: have.version, hash: have.hash, files: shown(have.files) } : null,
  };
}

/**
 * Saves what a preview showed. Nothing is fetched: the files are the ones kept with the preview,
 * named by its id and their hash, and they pass the same check again before they are stored.
 */
export async function saveSkillImport(actor: Actor, input: { previewId: string; hash: string }, deps: Pick<Deps, "now"> = {}): Promise<SkillSaved> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can change the organization’s skills." });
  if (!(await withinRate(actor.organizationId))) return TOO_FAST;
  const now = deps.now ?? new Date();
  const [kept] = await db.select().from(skillImportPreview).where(and(eq(skillImportPreview.id, input.previewId), eq(skillImportPreview.organizationId, actor.organizationId))).limit(1);
  const fresh = kept && now.getTime() - kept.createdAt.getTime() < IMPORT_PREVIEW_MINUTES * 60_000;
  if (!kept || !fresh || !kept.files || !kept.source || kept.hash !== input.hash) return { ok: false, problems: ["That preview is no longer kept. Look the skill up again, and save from the new preview."] };
  const files = kept.files.map((f): SkillFile => ({ path: f.path, executable: f.executable, content: Buffer.from(f.content, f.encoding === "base64" ? "base64" : "utf8") }));
  const checked = checkFiles(actor.organizationId, files);
  if (!checked.ok) return checked;
  if (checked.skill.hash !== kept.hash) return { ok: false, problems: ["That preview is no longer kept. Look the skill up again, and save from the new preview."] };
  const [have] = await db.select({ id: orgSkill.id }).from(orgSkill).where(and(eq(orgSkill.organizationId, actor.organizationId), eq(orgSkill.kind, "skill"), eq(orgSkill.name, checked.skill.name), isNull(orgSkill.deletedAt))).limit(1);
  // Who fetched it and when stay as they were; who saved it is on the version.
  const saved = await storeSkillFiles(actor, { id: have?.id, files, note: null, origin: "import", originDetail: null, source: kept.source });
  // A preview is saved once. Its row stays for the hour's count, without its files.
  if (saved.ok) await db.update(skillImportPreview).set({ files: null, hash: null }).where(eq(skillImportPreview.id, kept.id));
  return saved;
}
