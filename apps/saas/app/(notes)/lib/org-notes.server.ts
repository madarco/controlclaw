import "server-only";
import { eq } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { checkNotesSet, notesNameProblem, type NotesFile } from "@controlclaw/templates/notes-directory";
import { skillPathProblem } from "@controlclaw/templates/skill-directory";
import { isTextFile, type SkillFile } from "@controlclaw/templates/skill-files";
import { NOTES_LIMITS, SKILL_DIRECTORY_LIMITS } from "@controlclaw/templates/skill-names";
import { cuid, db } from "@/lib/db";
import { orgSkillVersion } from "@/lib/db/schema/skills";
import { emit } from "@/lib/events";
import type { MemberRole } from "@/lib/permissions";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { deleteDirectoryRow, directoryRows, storeDirectoryVersion, TOO_FAST, withinRate } from "@/app/(skills)/lib/org-skills.server";
import { agentCounts, agentsOfSkill, closeStaleStarts, defaultSkillNames } from "@/app/(skills)/lib/skill-installs.server";
import { unzipSkill } from "@/app/(skills)/lib/skill-zip";
import type { NotesCheck, NotesDetail, NotesFileData, NotesListItem, NotesSaved, NotesUploaded, SaveNotesInput } from "./org-notes.schema";

/**
 * Shared notes (docs/features/shared-notes.md): sets of Markdown an organization writes once, for
 * its agents to search.
 *
 * A set is stored like one of the organization's skills, in the same tables with `kind: "notes"`,
 * so a saved version never changes, a version an agent was given is never removed, and the limits
 * and the rate limit are the ones skills have. What differs is the check: only Markdown that is
 * text, nothing that can be run, no setup, and at most one short file that is always loaded.
 *
 * - Every member reads; only an owner or admin saves, uploads or deletes.
 * - A set is text ControlClaw stores and hands to the agents it is put on, and every agent that
 *   has it can repeat it to whoever talks to that agent. So it holds no secrets: every line is
 *   checked before it is stored.
 */

type Actor = { userId: string; organizationId: string; memberRole: MemberRole };

function mustManage(actor: Pick<Actor, "memberRole">): void {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can change the organization’s shared notes." });
}

const BOM = "﻿";
/** The files a page sent, as bytes. A byte-order mark at the start of a file, which nobody sees, is taken off before the check and the hash. */
const toBytes = (files: NotesFileData[]): SkillFile[] => files.map((f) => ({ path: f.path, executable: false, content: Buffer.from(f.content.startsWith(BOM) ? f.content.slice(1) : f.content, "utf8") }));

export async function checkNotes(actor: Actor, input: { files: NotesFileData[]; always: string | null }): Promise<NotesCheck> {
  mustManage(actor);
  if (!(await withinRate(actor.organizationId))) return TOO_FAST;
  return checkNotesSet(toBytes(input.files), input.always);
}

/**
 * An upload, unpacked and checked, for the editor to show. Nothing is stored. One `.md` file is a
 * set of one; anything else must be a zip of Markdown files. The zip is read by the reader skills
 * use, with the larger limits a set of notes has.
 */
export async function readNotesUpload(actor: Actor, input: { name: string; data: string }): Promise<NotesUploaded> {
  mustManage(actor);
  if (!(await withinRate(actor.organizationId))) return TOO_FAST;
  const raw = Buffer.from(input.data, "base64");
  if (raw.length > SKILL_DIRECTORY_LIMITS.uploadBytes) return { ok: false, problems: [`The upload is larger than ${SKILL_DIRECTORY_LIMITS.uploadBytes / (1024 * 1024)} MB.`] };
  const isZip = raw.length >= 4 && raw.readUInt32LE(0) === 0x04034b50;
  let files: SkillFile[];
  let dropped: string[] = [];
  if (isZip) {
    const unzipped = unzipSkill(raw, { files: NOTES_LIMITS.files, fileBytes: NOTES_LIMITS.fileBytes, totalBytes: NOTES_LIMITS.totalBytes, what: "a set of notes" });
    if (!unzipped.ok) return unzipped;
    // `.markdown` is Markdown too: such a file is taken as `.md`, as a single uploaded file is, unless that name is already there.
    const taken = new Set(unzipped.files.map((f) => f.path.toLowerCase()));
    files = unzipped.files.map((f) => {
      const md = f.path.replace(/\.markdown$/i, ".md");
      return { ...f, path: md !== f.path && !taken.has(md.toLowerCase()) ? md : f.path, executable: false };
    });
    dropped = unzipped.dropped;
  } else if (/\.(md|markdown)$/i.test(input.name) && isTextFile(raw)) {
    const name = input.name.replace(/^.*[\\/]/, "").replace(/\.markdown$/i, ".md");
    files = [{ path: skillPathProblem(name) ? "notes.md" : name, content: raw, executable: false }];
  } else {
    return { ok: false, problems: ["Upload a Markdown file, or a zip of Markdown files."] };
  }
  // A file that is not text cannot be shown in the editor, and is not a note: said here, with nothing handed back.
  const notText = files.filter((f) => !isTextFile(f.content)).map((f) => f.path);
  if (notText.length) return { ok: false, problems: [`${notText.slice(0, 5).join(", ")}: not text. A set of notes holds Markdown files only.`] };
  const data = files.map((f) => ({ path: f.path, content: f.content.toString("utf8").replace(/^﻿/, "") }));
  const checked = checkNotesSet(toBytes(data), null);
  if (!checked.ok && files.some((f) => skillPathProblem(f.path))) return checked;
  return { ok: true, files: data, dropped, check: checked };
}

type Found = Awaited<ReturnType<typeof directoryRows>>[number];

const item = (found: Found, on: { agents: number; forNewAgents: boolean }): NotesListItem => ({
  id: found.row.id,
  name: found.row.name,
  title: found.row.title,
  description: found.row.description,
  version: found.version,
  hash: found.hash,
  fileCount: found.row.fileCount,
  hasAlways: !!found.alwaysPath,
  bytes: found.bytes,
  agents: on.agents,
  forNewAgents: on.forNewAgents,
  updatedAt: found.createdAt.toISOString(),
  updatedBy: found.createdBy,
});

/** The organization's sets of notes. Every member reads the list. */
export async function listOrgNotes(organizationId: string): Promise<NotesListItem[]> {
  await closeStaleStarts(organizationId).catch(() => undefined);
  const [rows, counts, defaults] = await Promise.all([directoryRows(organizationId, undefined, "notes"), agentCounts(organizationId), defaultSkillNames(organizationId, "notes")]);
  return rows.map((found) => item(found, { agents: counts.get(found.row.id) ?? 0, forNewAgents: defaults.has(found.row.name) }));
}

/** One set with every file of its current version. Every member reads it. */
export async function getOrgNotes(organizationId: string, id: string): Promise<NotesDetail> {
  const [found] = await directoryRows(organizationId, id, "notes");
  if (!found) throw new ORPCError("NOT_FOUND");
  await closeStaleStarts(organizationId).catch(() => undefined);
  const [full] = await db.select({ files: orgSkillVersion.files, bytes: orgSkillVersion.bytes, note: orgSkillVersion.note, alwaysPath: orgSkillVersion.alwaysPath }).from(orgSkillVersion).where(eq(orgSkillVersion.id, found.row.currentVersionId)).limit(1);
  if (!full) throw new ORPCError("NOT_FOUND");
  const [onAgents, defaults] = await Promise.all([agentsOfSkill(organizationId, found.row.id), defaultSkillNames(organizationId, "notes")]);
  const files = full.files.map((f) => ({ path: f.path, content: f.content }));
  const summary: NotesFile[] = full.files.map((f) => ({ path: f.path, bytes: Buffer.byteLength(f.content, "utf8"), always: f.path === full.alwaysPath }));
  return {
    ...item(found, { agents: onAgents.filter((a) => a.state === "installed").length, forNewAgents: defaults.has(found.row.name) }),
    files,
    summary,
    always: full.alwaysPath,
    note: full.note,
    onAgents: onAgents.map(({ settingsWaiting: _none, ...agent }) => agent),
  };
}

/**
 * Saves a new set, or the next version of one. A set's name is given by the person and never
 * changes: it is the set's folder on every agent that has it. The title and the description are
 * what people read, and can change with any version.
 */
export async function saveOrgNotes(actor: Actor, input: SaveNotesInput): Promise<NotesSaved> {
  mustManage(actor);
  if (!(await withinRate(actor.organizationId))) return TOO_FAST;
  const nameProblem = notesNameProblem(input.name);
  if (nameProblem) return { ok: false, problems: [nameProblem] };
  const bytes = toBytes(input.files);
  const checked = checkNotesSet(bytes, input.always);
  if (!checked.ok) return checked;
  const set = checked.set;
  const versionId = cuid();
  const saved = await storeDirectoryVersion(actor, {
    kind: "notes",
    id: input.id,
    idPrefix: "nts",
    name: input.name,
    most: NOTES_LIMITS.sets,
    version: {
      id: versionId,
      organizationId: actor.organizationId,
      hash: set.hash,
      // Exactly the files the hash was made from, in the order they are shown.
      files: [...bytes].sort((a, b) => a.path.localeCompare(b.path)).map((f) => ({ path: f.path, executable: false, content: f.content.toString("utf8"), encoding: "utf8" as const })),
      setup: null,
      summary: [],
      alwaysPath: set.always,
      bytes: set.bytes,
      note: input.note || null,
      createdByUserId: actor.userId,
    },
    head: { title: input.title, description: input.description || null, category: null, currentVersionId: versionId, fileCount: set.files.length, runnableCount: 0, todoCount: 0, updatedAt: new Date() },
    row: { origin: input.origin ?? "editor", originDetail: null },
    words: {
      taken: `You already have a set of notes named ${input.name}. Open it to save a new version, or give this one another name.`,
      renamed: (have) => `This set is named ${have}. The name is its folder on every agent that has it, so it does not change. Save this as a new set instead.`,
      most: `An organization keeps at most ${NOTES_LIMITS.sets} sets of notes. Delete one you no longer use.`,
    },
  });
  if ("problems" in saved) return { ok: false, problems: saved.problems };
  // A change of only the title or the description is not a version, and Activity does not call it one.
  if (saved.retitled) {
    await emit({ type: "org_notes.retitled", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { notes: saved.id, notesName: input.name, notesTitle: input.title } });
    return { ok: true, id: saved.id, version: saved.version };
  }
  await emit({ type: "org_notes.saved", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { notes: saved.id, notesName: input.name, notesTitle: input.title, version: saved.version, hash: set.hash, files: set.files.length } });
  return { ok: true, id: saved.id, version: saved.version };
}

/** Removes a set from the organization's notes. An agent that has it keeps its copy until the set is removed from that agent. */
export async function deleteOrgNotes(actor: Actor, id: string): Promise<void> {
  mustManage(actor);
  const name = await deleteDirectoryRow(actor, id, "notes");
  if (name === null) throw new ORPCError("NOT_FOUND");
  await emit({ type: "org_notes.deleted", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { notes: id, notesName: name } });
}
