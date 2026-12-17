import "server-only";
import { and, count, desc, eq, inArray, isNotNull, isNull, sql, sum } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import type { SkillSetup } from "@controlclaw/templates/schema";
import { checkDirectorySkill, isTextFile, skillPathProblem, type DirectorySkill, type DirectorySkillFile } from "@controlclaw/templates/skill-directory";
import { skillScripts, type SkillFile } from "@controlclaw/templates/skill-files";
import { SKILL_DIRECTORY_LIMITS } from "@controlclaw/templates/skill-names";
import { cuid, db } from "@/lib/db";
import { user } from "@/lib/db/schema/auth";
import { agentBatch } from "@/lib/db/schema/agent-batch";
import { agentSkill, orgSkill, orgSkillDefault, orgSkillRate, orgSkillVersion, skillApply, type DirectoryKind, type SkillSource, type StoredSkillFile } from "@/lib/db/schema/skills";
import { emit } from "@/lib/events";
import type { MemberRole } from "@/lib/permissions";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { SettingStepError, prepareSetting } from "@/app/(templates)/lib/setting-tools.server";
import { BUILTIN_SKILL_FILES } from "./builtin-skill-files.generated";
import { BUILTIN_SKILLS } from "./builtin-skills.generated";
import { ORG_SKILL_LIMIT, splitFrontMatter, type SaveSkillInput, type SkillCheck, type SkillChecked, type SkillDetail, type SkillFileData, type SkillListItem, type SkillSaved, type SkillSetupView, type SkillSourceView, type SkillUploaded } from "./org-skills.schema";
import { agentCounts, agentsOfSkill, closeStaleStarts, defaultSkillNames } from "./skill-installs.server";
import { unzipSkill } from "./skill-zip";

/**
 * The skills directory (docs/features/skills.md).
 *
 * An organization's skill is stored as its files, in ControlClaw's database, and ControlClaw hands
 * those files to the agents it is installed on (the same trust as an organization's template,
 * docs/plans/skills-directory.md "Trust"). So the rules here are the whole gate on what is stored:
 * - every member reads; only an owner or admin saves, uploads or deletes;
 * - the files pass one check (`checkDirectorySkill`: the limits, the paths, a secret check on every
 *   file, the name) before they are stored, whether they were typed or came out of a zip;
 * - a saved version's files never change. An edit is the next version, with its own hash.
 */

type Actor = { userId: string; organizationId: string; memberRole: MemberRole };

function mustManage(actor: Pick<Actor, "memberRole">): void {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can change the organization’s skills." });
}

const jsonText = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value, null, 2)) ?? "";

function setupView(setup: SkillSetup | null | undefined): SkillSetupView | null {
  if (!setup || (!setup.steps.length && !setup.todo.length)) return null;
  return { steps: setup.steps.map((s) => ({ id: s.id, title: s.title ?? s.id, tool: s.spec.tool, values: jsonText(s.spec.values) })), todo: setup.todo };
}

/** The files a page sent, as bytes. A base64 file must be exactly what its bytes encode to, so one content has one spelling. */
function toBytes(files: SkillFileData[]): { files: SkillFile[] } | { problems: string[] } {
  const problems: string[] = [];
  const out = files.map((f): SkillFile => {
    const content = Buffer.from(f.content, f.encoding === "base64" ? "base64" : "utf8");
    if (f.encoding === "base64" && content.toString("base64") !== f.content) problems.push(`${f.path.slice(0, 80)}: its content could not be read`);
    return withoutBom({ path: f.path, executable: f.executable, content });
  });
  return problems.length ? { problems } : { files: out };
}

/**
 * A text file saved by some editors starts with a byte-order mark, which nobody sees. It is taken
 * off, here, before the check and the hash, so what is stored is what was checked.
 */
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
export const withoutBom = (file: SkillFile): SkillFile => (file.content.subarray(0, 3).equals(BOM) && isTextFile(file.content.subarray(3)) ? { ...file, content: file.content.subarray(3) } : file);

/**
 * Counts this call against the organization's minute, in one statement. False when the minute is
 * used up. Check and Upload store nothing, but each parses up to 2 MB, so they are counted with Save.
 */
export async function withinRate(organizationId: string, now = new Date()): Promise<boolean> {
  const minuteAgo = new Date(now.getTime() - 60_000);
  const [row] = await db
    .insert(orgSkillRate)
    .values({ organizationId, since: now, count: 1 })
    .onConflictDoUpdate({
      target: orgSkillRate.organizationId,
      set: {
        since: sql`case when ${orgSkillRate.since} < ${minuteAgo} then ${now} else ${orgSkillRate.since} end`,
        count: sql`case when ${orgSkillRate.since} < ${minuteAgo} then 1 else ${orgSkillRate.count} + 1 end`,
      },
    })
    .returning({ count: orgSkillRate.count });
  return (row?.count ?? 1) <= SKILL_DIRECTORY_LIMITS.callsPerMinute;
}
export const TOO_FAST = { ok: false as const, problems: ["That is a lot of checks and saves in one minute. Wait a moment and try again."] };

/** As they are stored and shown: text as text, anything else as base64. */
export const toData = (files: SkillFile[]): StoredSkillFile[] =>
  files.map((f) => (isTextFile(f.content) ? { path: f.path, executable: f.executable, content: f.content.toString("utf8"), encoding: "utf8" as const } : { path: f.path, executable: f.executable, content: f.content.toString("base64"), encoding: "base64" as const }));

/**
 * The one check: `checkDirectorySkill`, then the console's own rules for each settings step (a tool
 * a setup may name, with values it may give), so a step that could never be confirmed is refused
 * when the skill is saved and not found on an agent.
 */
export function checkFiles(organizationId: string, files: SkillFile[]): { ok: true; skill: DirectorySkill } | { ok: false; problems: string[] } {
  const checked = checkDirectorySkill(files);
  if (!checked.ok) return checked;
  const problems: string[] = [];
  for (const step of checked.skill.setup?.steps ?? []) {
    try {
      prepareSetting({ id: "agent", name: "agent", organizationId }, step.spec.tool, step.spec.values, step.id);
    } catch (error) {
      if (!(error instanceof SettingStepError)) throw error;
      problems.push(`controlclaw.yaml: step "${step.id}": ${error.message}`);
    }
  }
  return problems.length ? { ok: false, problems } : checked;
}

export const checkedView = (skill: DirectorySkill): SkillChecked => ({ name: skill.name, title: skill.title, description: skill.description, category: skill.category, hash: skill.hash, bytes: skill.bytes, files: skill.files, setup: setupView(skill.setup) });

export async function checkSkill(actor: Actor, files: SkillFileData[]): Promise<SkillCheck> {
  mustManage(actor);
  if (!(await withinRate(actor.organizationId))) return TOO_FAST;
  const bytes = toBytes(files);
  if ("problems" in bytes) return { ok: false, problems: bytes.problems };
  const checked = checkFiles(actor.organizationId, bytes.files);
  return checked.ok ? { ok: true, skill: checkedView(checked.skill) } : checked;
}

/**
 * An upload, unpacked and checked, for the editor to show. Nothing is stored: the person reads what
 * came out of the zip and presses Save. A `SKILL.md` is taken as it is; anything else must be a zip.
 */
export async function readSkillUpload(actor: Actor, input: { name: string; data: string }): Promise<SkillUploaded> {
  mustManage(actor);
  if (!(await withinRate(actor.organizationId))) return TOO_FAST;
  const raw = Buffer.from(input.data, "base64");
  if (raw.length > SKILL_DIRECTORY_LIMITS.uploadBytes) return { ok: false, problems: [`The upload is larger than ${SKILL_DIRECTORY_LIMITS.uploadBytes / (1024 * 1024)} MB.`] };
  const isZip = raw.length >= 4 && raw.readUInt32LE(0) === 0x04034b50;
  let files: SkillFile[];
  let dropped: string[] = [];
  if (isZip) {
    const unzipped = unzipSkill(raw);
    if (!unzipped.ok) return unzipped;
    files = unzipped.files.map(withoutBom);
    dropped = unzipped.dropped;
  } else if (/\.(md|markdown)$/i.test(input.name) && isTextFile(raw)) {
    files = [withoutBom({ path: "SKILL.md", content: raw, executable: false })];
  } else {
    return { ok: false, problems: ["Upload a SKILL.md, or a zip of the skill’s folder."] };
  }
  const checked = checkFiles(actor.organizationId, files);
  // The files go back to the editor also when the check found something: most problems are fixed
  // there. Not when a path is not one a skill can have: the editor could only show a broken list.
  if (!checked.ok && files.some((f) => skillPathProblem(f.path))) return checked;
  return { ok: true, files: toData(files), dropped, check: checked.ok ? { ok: true, skill: checkedView(checked.skill) } : checked };
}

type Row = typeof orgSkill.$inferSelect;
type VersionHead = { version: number; hash: string; createdAt: Date; createdBy: string | null };

/** A version's source as the pages show it: without who fetched it by id, with their name. */
export const sourceView = (source: SkillSource | null | undefined, by: string | null): SkillSourceView | null => {
  if (!source) return null;
  const { fetchedByUserId: _by, ...shown } = source;
  return { ...shown, fetchedBy: by } as SkillSourceView;
};

const item = (row: Row, v: VersionHead, on: { agents: number; forNewAgents: boolean }): SkillListItem => ({
  agents: on.agents,
  forNewAgents: on.forNewAgents,
  id: row.id,
  source: "organization",
  name: row.name,
  title: row.title,
  description: row.description,
  category: row.category,
  version: v.version,
  hash: v.hash,
  fileCount: row.fileCount,
  runnable: row.runnableCount,
  todo: row.todoCount,
  everyAgent: false,
  updatedAt: v.createdAt.toISOString(),
  updatedBy: v.createdBy,
  imported: row.origin === "import",
  fromAgent: row.origin === "agent" ? (row.originDetail?.from ?? "an agent") : null,
});

/** A skill with the head of its current version. Nothing of the version's files, their list or its setup: the counts are on the skill's own row. */
const rowsOf = (organizationId: string, id?: string, kind: DirectoryKind = "skill") =>
  db
    .select({ row: orgSkill, version: orgSkillVersion.version, hash: orgSkillVersion.hash, bytes: orgSkillVersion.bytes, alwaysPath: orgSkillVersion.alwaysPath, createdAt: orgSkillVersion.createdAt, createdBy: user.name })
    .from(orgSkill)
    .innerJoin(orgSkillVersion, eq(orgSkillVersion.id, orgSkill.currentVersionId))
    .leftJoin(user, eq(user.id, orgSkillVersion.createdByUserId))
    .where(and(eq(orgSkill.organizationId, organizationId), eq(orgSkill.kind, kind), isNull(orgSkill.deletedAt), ...(id ? [eq(orgSkill.id, id)] : [])))
    .orderBy(orgSkill.name)
    .limit(id ? 1 : ORG_SKILL_LIMIT);
/** The rows of the directory of one kind, each with the head of its current version. For the notes pages, which share these tables. */
export const directoryRows = rowsOf;

/** The organization's skills. Every member reads the list. */
export async function listOrgSkills(organizationId: string): Promise<SkillListItem[]> {
  // A hand-out whose agent never came back is closed here, so the counts and "waiting" are true when they are read.
  await closeStaleStarts(organizationId).catch(() => undefined);
  const [rows, counts, defaults] = await Promise.all([rowsOf(organizationId), agentCounts(organizationId), defaultSkillNames(organizationId)]);
  return rows.map(({ row, ...v }) => item(row, v, { agents: counts.get(row.id) ?? 0, forNewAgents: defaults.has(row.name) }));
}

/**
 * One of the organization's skills with the files of its current version. Every member reads it.
 * A file that is not text is never shown, so its bytes are sent only `forEdit`, to the editor,
 * which has to send them back with the next version.
 */
export async function getOrgSkill(organizationId: string, id: string, options: { forEdit?: boolean } = {}): Promise<SkillDetail> {
  const [found] = await rowsOf(organizationId, id);
  if (!found) throw new ORPCError("NOT_FOUND");
  await closeStaleStarts(organizationId).catch(() => undefined);
  const { row, ...v } = found;
  const [full] = await db.select({ files: orgSkillVersion.files, summary: orgSkillVersion.summary, setup: orgSkillVersion.setup, bytes: orgSkillVersion.bytes, note: orgSkillVersion.note, source: orgSkillVersion.source }).from(orgSkillVersion).where(eq(orgSkillVersion.id, row.currentVersionId)).limit(1);
  if (!full) throw new ORPCError("NOT_FOUND");
  // Where it came from: this version's own source, or else the newest imported version it was edited from.
  const [imported] = full.source
    ? []
    : await db
        .select({ version: orgSkillVersion.version, source: orgSkillVersion.source, by: user.name })
        .from(orgSkillVersion)
        .leftJoin(user, sql`${user.id} = ${orgSkillVersion.source}->>'fetchedByUserId'`)
        .where(and(eq(orgSkillVersion.skillId, row.id), isNotNull(orgSkillVersion.source)))
        .orderBy(desc(orgSkillVersion.version))
        .limit(1);
  // Who fetched it, which is the person who looked it up: not always who pressed Save.
  const [fetchedBy] = full.source ? await db.select({ name: user.name }).from(user).where(eq(user.id, full.source.fetchedByUserId)).limit(1) : [];
  const fetcher = full.source ? (fetchedBy?.name ?? null) : null;
  const files = options.forEdit ? full.files : full.files.map((f) => (f.encoding === "base64" ? { ...f, content: "" } : f));
  const [onAgents, defaults] = await Promise.all([agentsOfSkill(organizationId, row.id), defaultSkillNames(organizationId)]);
  return { ...item(row, v, { agents: onAgents.filter((a) => a.state === "installed").length, forNewAgents: defaults.has(row.name) }), bytes: full.bytes, summary: full.summary, setup: setupView(full.setup), files, note: full.note, onAgents, importedFrom: sourceView(full.source, fetcher), importedEarlier: imported?.source ? { version: imported.version, source: sourceView(imported.source, imported.by)! } : null };
}

/** One of ControlClaw's skills as the console shows it: what `packages/skills` has, built into this release. */
function builtin(name: string): SkillDetail | null {
  const stored = Object.hasOwn(BUILTIN_SKILL_FILES, name) ? BUILTIN_SKILL_FILES[name] : undefined;
  const hash = Object.hasOwn(BUILTIN_SKILLS, name) ? BUILTIN_SKILLS[name] : undefined;
  if (!stored || !hash) return null;
  const files = stored.map((f): SkillFile => ({ path: f.path, executable: f.executable, content: Buffer.from(f.content, "utf8") }));
  const runnable = new Set(skillScripts(files));
  const summary = files
    .map((f): DirectorySkillFile => ({ path: f.path, bytes: f.content.length, binary: false, is: f.path === "SKILL.md" ? "instructions" : runnable.has(f.path) ? "runnable" : "file" }))
    .sort((a, b) => (a.path === "SKILL.md" ? -1 : b.path === "SKILL.md" ? 1 : a.path.localeCompare(b.path)));
  const front = new Map(splitFrontMatter(stored.find((f) => f.path === "SKILL.md")?.content ?? "").front);
  return {
    id: null,
    source: "controlclaw",
    name,
    title: name,
    description: front.get("description")?.slice(0, 300) || null,
    category: null,
    version: null,
    hash,
    fileCount: summary.length,
    runnable: summary.filter((f) => f.is === "runnable").length,
    todo: 0,
    everyAgent: true,
    agents: null,
    forNewAgents: false,
    onAgents: [],
    updatedAt: null,
    updatedBy: null,
    imported: false,
    fromAgent: null,
    importedFrom: null,
    importedEarlier: null,
    bytes: summary.reduce((sum, f) => sum + f.bytes, 0),
    summary,
    setup: null,
    files: stored.map((f) => ({ ...f, encoding: "utf8" as const })),
    note: null,
  };
}

export function listBuiltinSkills(): SkillListItem[] {
  return Object.keys(BUILTIN_SKILLS)
    .sort()
    .flatMap((name) => {
      const skill = builtin(name);
      if (!skill) return [];
      const { bytes: _bytes, summary: _summary, setup: _setup, files: _files, note: _note, onAgents: _onAgents, importedFrom: _from, importedEarlier: _earlier, ...listed } = skill;
      return [listed];
    });
}

export function getBuiltinSkill(name: string): SkillDetail {
  const skill = builtin(name);
  if (!skill) throw new ORPCError("NOT_FOUND");
  return skill;
}

/** Two saves at once: the database's unique index is what decides. */
const isUniqueViolation = (error: unknown) => (error as { code?: string; cause?: { code?: string } })?.code === "23505" || (error as { cause?: { code?: string } })?.cause?.code === "23505";
const TAKEN = (name: string) => `You already have a skill named ${name}. Open it to save a new version, or give this one another name in SKILL.md.`;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** How long a finished Create several still pins its skills: its failed rows can be retried. */
const BATCH_PIN_DAYS = 30;

/**
 * The versions something still needs the files of, and so are never removed: one an agent was
 * given (`agent_skill`), one an install that is still open names (`skill_apply`), one a Create
 * several was confirmed with (`agent_batch`). None of the three has a foreign key to a version, so
 * this is the one place that says what holds one.
 */
async function pinnedVersions(tx: Tx, organizationId: string): Promise<Set<string>> {
  const onAgents = await tx.select({ id: agentSkill.versionId }).from(agentSkill).where(and(eq(agentSkill.organizationId, organizationId), isNotNull(agentSkill.versionId)));
  const versionIds = (column: typeof skillApply.skills | typeof agentBatch.skills) => sql<string[] | null>`(select jsonb_agg(entry->>'versionId') from jsonb_array_elements(${column}) entry where entry->>'versionId' is not null)`;
  const applies = await tx.select({ ids: versionIds(skillApply.skills) }).from(skillApply).where(and(eq(skillApply.organizationId, organizationId), eq(skillApply.status, "live")));
  const batches = await tx
    .select({ ids: versionIds(agentBatch.skills) })
    .from(agentBatch)
    .where(and(eq(agentBatch.organizationId, organizationId), isNotNull(agentBatch.skills), sql`(${agentBatch.status} = 'running' or ${agentBatch.createdAt} > now() - make_interval(days => ${BATCH_PIN_DAYS}))`));
  return new Set([...onAgents.map((r) => r.id), ...applies.flatMap((r) => r.ids ?? []), ...batches.flatMap((r) => r.ids ?? [])].filter((id): id is string => !!id));
}

/**
 * Removes what a deleted skill left: its versions that nothing pins, and then the skill's row when
 * no version is left. Run at each delete and each save, so versions freed later (their agent was
 * deleted) go at the next one.
 */
async function purgeDeleted(tx: Tx, organizationId: string, pinned: Set<string>): Promise<void> {
  const left = await tx
    .select({ id: orgSkillVersion.id })
    .from(orgSkillVersion)
    .innerJoin(orgSkill, eq(orgSkill.id, orgSkillVersion.skillId))
    .where(and(eq(orgSkill.organizationId, organizationId), isNotNull(orgSkill.deletedAt)));
  const gone = left.map((v) => v.id).filter((id) => !pinned.has(id));
  if (gone.length) await tx.delete(orgSkillVersion).where(inArray(orgSkillVersion.id, gone));
  await tx.delete(orgSkill).where(and(eq(orgSkill.organizationId, organizationId), isNotNull(orgSkill.deletedAt), sql`not exists (select 1 from ${orgSkillVersion} where ${orgSkillVersion.skillId} = ${orgSkill.id})`));
}

const mb = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;

type NewVersion = Omit<typeof orgSkillVersion.$inferInsert, "skillId" | "version">;
/** `origin`: set on a row that already exists only by an import, which is from then on where the skill came from. */
type Head = Pick<typeof orgSkill.$inferInsert, "title" | "description" | "category" | "currentVersionId" | "fileCount" | "runnableCount" | "todoCount" | "updatedAt"> & Partial<Pick<typeof orgSkill.$inferInsert, "origin" | "originDetail">>;

/**
 * Stores a new row of the directory, or the next version of one, for a skill or a notes set: the
 * part the two share. One save at a time for an organization, so the count, the name, the version
 * number and the bytes are read and written together.
 *
 * - The name of an existing row does not change: it is its folder on every agent that has it.
 * - The same files as the current version are not a version.
 * - Older versions make room, oldest first: past the number kept, and when the organization is at
 *   its size. Never one that is pinned, and never the current one until the new one is in.
 */
export async function storeDirectoryVersion(
  actor: Actor,
  spec: {
    kind: DirectoryKind;
    id?: string;
    idPrefix: string;
    name: string;
    most: number;
    version: NewVersion;
    head: Head;
    row: Pick<typeof orgSkill.$inferInsert, "origin" | "originDetail">;
    words: { taken: string; renamed: (have: string) => string; most: string };
  },
): Promise<{ id: string; version: number; /** Only the title or the description changed: no new version was made. */ retitled?: true } | { problems: string[] }> {
  const { version, head } = spec;
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`org_skill:${actor.organizationId}`}))`);
      const pinned = await pinnedVersions(tx, actor.organizationId);
      await purgeDeleted(tx, actor.organizationId, pinned);
      // Skills and notes together: one size for what an organization keeps here.
      const stored = async () => Number((await tx.select({ total: sum(orgSkillVersion.bytes) }).from(orgSkillVersion).where(eq(orgSkillVersion.organizationId, actor.organizationId)))[0]?.total ?? 0);
      const full = { problems: [`Your organization's skills and notes take ${mb(await stored())} with every version that is kept, and the most is ${mb(SKILL_DIRECTORY_LIMITS.storedBytes)}. Delete one you no longer use.`] };

      if (spec.id) {
        const [row] = await tx.select().from(orgSkill).where(and(eq(orgSkill.id, spec.id), eq(orgSkill.organizationId, actor.organizationId), eq(orgSkill.kind, spec.kind), isNull(orgSkill.deletedAt))).limit(1);
        if (!row) throw new ORPCError("NOT_FOUND");
        if (row.name !== spec.name) return { problems: [spec.words.renamed(row.name)] };
        const versions = await tx.select({ id: orgSkillVersion.id, version: orgSkillVersion.version, hash: orgSkillVersion.hash, bytes: orgSkillVersion.bytes }).from(orgSkillVersion).where(eq(orgSkillVersion.skillId, row.id)).orderBy(orgSkillVersion.version);
        const current = versions.find((v) => v.id === row.currentVersionId);
        if (current?.hash === version.hash) {
          // The same files. For a set of notes the title and the description are not in the files:
          // changing only those is saved, on the row, with no new version.
          const retitled = spec.kind === "notes" && (row.title !== head.title || (row.description ?? null) !== (head.description ?? null));
          if (!retitled) return { problems: [`Nothing changed since version ${current.version}.`] };
          await tx.update(orgSkill).set({ title: head.title, description: head.description, updatedAt: head.updatedAt }).where(eq(orgSkill.id, row.id));
          return { id: row.id, version: current.version, retitled: true as const };
        }
        const droppable = versions.filter((v) => !pinned.has(v.id) && v.id !== row.currentVersionId);
        let over = (await stored()) + version.bytes - SKILL_DIRECTORY_LIMITS.storedBytes;
        let extra = versions.length + 1 - SKILL_DIRECTORY_LIMITS.versions;
        const drop: string[] = [];
        for (const old of droppable) {
          if (over <= 0 && extra <= 0) break;
          drop.push(old.id);
          over -= old.bytes;
          extra--;
        }
        if (over > 0) return full;
        if (drop.length) await tx.delete(orgSkillVersion).where(inArray(orgSkillVersion.id, drop));
        const next = (versions.at(-1)?.version ?? 0) + 1;
        await tx.insert(orgSkillVersion).values({ ...version, skillId: row.id, version: next });
        await tx.update(orgSkill).set(head).where(eq(orgSkill.id, row.id));
        return { id: row.id, version: next };
      }
      const ofKind = and(eq(orgSkill.organizationId, actor.organizationId), eq(orgSkill.kind, spec.kind), isNull(orgSkill.deletedAt));
      const [{ total } = { total: 0 }] = await tx.select({ total: count() }).from(orgSkill).where(ofKind);
      if (total >= spec.most) return { problems: [spec.words.most] };
      const [same] = await tx.select({ id: orgSkill.id }).from(orgSkill).where(and(ofKind, eq(orgSkill.name, spec.name))).limit(1);
      if (same) return { problems: [spec.words.taken] };
      if ((await stored()) + version.bytes > SKILL_DIRECTORY_LIMITS.storedBytes) return full;
      const id = `${spec.idPrefix}-${cuid()}`;
      await tx.insert(orgSkill).values({ id, organizationId: actor.organizationId, kind: spec.kind, name: spec.name, ...head, ...spec.row, createdByUserId: actor.userId });
      await tx.insert(orgSkillVersion).values({ ...version, skillId: id, version: 1 });
      return { id, version: 1 };
    });
  } catch (error) {
    if (isUniqueViolation(error)) return { problems: [spec.words.taken] };
    throw error;
  }
}

/**
 * Removes a row of the directory (a skill or a notes set), and with it every version nothing pins.
 * A version an agent was given stays, with the row marked as deleted, so that agent's copy is
 * still known by its hash; it goes when nothing pins it any more. The name is free again at once.
 * Returns the name, or null when there is no such row.
 */
export async function deleteDirectoryRow(actor: Actor, id: string, kind: DirectoryKind): Promise<string | null> {
  const [row] = await db.transaction(async (tx) => {
    // Under the lock a save holds: a version saved at the same moment lands before the delete or is refused after it, never on a deleted row.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`org_skill:${actor.organizationId}`}))`);
    const gone = await tx
      .update(orgSkill)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(orgSkill.id, id), eq(orgSkill.organizationId, actor.organizationId), eq(orgSkill.kind, kind), isNull(orgSkill.deletedAt)))
      .returning({ name: orgSkill.name });
    // What is gone is not what new agents start with.
    if (gone[0]) await tx.delete(orgSkillDefault).where(and(eq(orgSkillDefault.organizationId, actor.organizationId), eq(orgSkillDefault.source, "organization"), eq(orgSkillDefault.kind, kind), eq(orgSkillDefault.name, gone[0].name)));
    // And is not handed to an agent that was still waiting for it: the row says so, and lets go of the version.
    if (gone.length) await tx.update(agentSkill).set({ state: "deleted", versionId: null, updatedAt: new Date() }).where(and(eq(agentSkill.organizationId, actor.organizationId), eq(agentSkill.skillId, id), eq(agentSkill.state, "asked")));
    if (gone.length) await purgeDeleted(tx, actor.organizationId, await pinnedVersions(tx, actor.organizationId));
    return gone;
  });
  return row?.name ?? null;
}

/**
 * Saves a new skill, or the next version of one. The name is the one in `SKILL.md`; a version of an
 * existing skill keeps that skill's name, since the name is the folder on every agent that has it.
 */
export async function saveOrgSkill(actor: Actor, input: SaveSkillInput): Promise<SkillSaved> {
  mustManage(actor);
  if (!(await withinRate(actor.organizationId))) return TOO_FAST;
  const bytes = toBytes(input.files);
  if ("problems" in bytes) return { ok: false, problems: bytes.problems };
  return storeSkillFiles(actor, { id: input.id, files: bytes.files, note: input.note, origin: input.origin ?? "editor", originDetail: input.origin === "copy" && input.copiedFrom ? { from: input.copiedFrom } : null });
}

/**
 * Checks a skill's files and stores them as a new skill or the next version of one: what Save does
 * for the editor, and for an import (`source`), which stores the files its preview showed.
 */
export async function storeSkillFiles(actor: Actor, input: { id?: string; files: SkillFile[]; note?: string | null; origin: "editor" | "upload" | "copy" | "import" | "agent"; originDetail: { from?: string } | null; source?: SkillSource }): Promise<SkillSaved> {
  const bytes = { files: input.files };
  const checked = checkFiles(actor.organizationId, bytes.files);
  if (!checked.ok) return checked;
  const skill = checked.skill;
  const kept = new Set(skill.files.map((f) => f.path));
  const version = {
    id: cuid(),
    organizationId: actor.organizationId,
    hash: skill.hash,
    // Exactly the files the hash was made from, in the order they are shown.
    files: toData(bytes.files.filter((f) => kept.has(f.path)).sort((a, b) => a.path.localeCompare(b.path))),
    setup: skill.setup,
    summary: skill.files,
    bytes: skill.bytes,
    note: input.note || null,
    ...(input.source ? { source: input.source } : {}),
    createdByUserId: actor.userId,
  };
  const head = {
    title: skill.title,
    description: skill.description,
    category: skill.category,
    currentVersionId: version.id,
    fileCount: skill.files.length,
    runnableCount: skill.files.filter((f) => f.is === "runnable").length,
    todoCount: skill.setup?.todo.length ?? 0,
    updatedAt: new Date(),
    // An import onto a skill the organization already has: from now on that is where it came from.
    ...(input.source ? { origin: "import" as const, originDetail: null } : {}),
  };

  const saved = await storeDirectoryVersion(actor, {
    kind: "skill",
    id: input.id,
    idPrefix: "skl",
    name: skill.name,
    most: ORG_SKILL_LIMIT,
    version,
    head,
    row: { origin: input.origin, originDetail: input.originDetail },
    words: {
      taken: TAKEN(skill.name),
      renamed: (have) => `SKILL.md names this skill ${skill.name}, and it is ${have}. The name is the skill's folder on every agent that has it, so it does not change. Save this as a new skill instead.`,
      most: `An organization keeps at most ${ORG_SKILL_LIMIT} skills. Delete one you no longer use.`,
    },
  });
  if ("problems" in saved) return { ok: false, problems: saved.problems };
  await emit({ type: "org_skill.saved", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { skill: saved.id, skillName: skill.name, version: saved.version, hash: skill.hash, files: skill.files.length, ...(input.source ? { importedFrom: input.source.kind === "clawhub" ? `ClawHub (${input.source.owner}/${input.source.slug} ${input.source.version})` : `GitHub (${input.source.owner}/${input.source.repo} at ${input.source.commit.slice(0, 12)})` } : {}) } });
  return { ok: true, ...saved };
}

/**
 * Removes a skill from the directory, and with it every version nothing pins. A version an agent
 * was given stays, with the skill's row marked as deleted, so that agent's copy is still known by
 * its hash; it goes when nothing pins it any more. The name is free again at once.
 */
export async function deleteOrgSkill(actor: Actor, id: string): Promise<void> {
  mustManage(actor);
  const name = await deleteDirectoryRow(actor, id, "skill");
  if (name === null) throw new ORPCError("NOT_FOUND");
  await emit({ type: "org_skill.deleted", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { skill: id, skillName: name } });
}
