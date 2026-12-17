import { createHash } from "node:crypto";
import { HIDDEN_CHARACTERS } from "./ids";
import { skillPathProblem } from "./skill-directory";
import { hashSkillFiles, isTextFile, skillSecrets, type SkillFile } from "./skill-files";
import { NOTES_LIMITS, NOTES_LIMITS_TEXT, SKILL_NAME } from "./skill-names";

/**
 * A set of shared notes as the console keeps it (docs/plans/shared-notes.md): Markdown files an
 * organization writes once and its agents search. Knowledge, not instructions with tools: only
 * `.md` files that are text, nothing that can be run, no setup. This is the one check a set passes
 * before it is stored, and before it is handed to an agent. It reads nothing from disk; the console
 * imports this file, so its relative imports have no extension.
 */

export const NOTES_PAYLOAD_ID = /^snt-[a-z0-9]{8,40}$/;
export function isNotesPayloadId(id: string | null | undefined): id is string {
  return !!id && NOTES_PAYLOAD_ID.test(id);
}

/** The most an agent reads for one payload: a set at its limit as JSON text, where a line break or a quote takes two bytes. */
export const NOTES_PAYLOAD_MAX_BYTES = NOTES_LIMITS.totalBytes * 2 + 512 * 1024;

export type NotesFile = { path: string; bytes: number; always: boolean };
export type NotesSet = {
  /** Names the files and which one is always loaded. */
  hash: string;
  bytes: number;
  files: NotesFile[];
  always: string | null;
};

/** One of a set's files as it travels: always text. */
export type NotesPayloadFile = { path: string; content: string };
export type NotesPayload = {
  kind: "notes";
  hash: string;
  set: { name: string; id: string; version: number; always: string | null };
  files: NotesPayloadFile[];
};

/** Changes when a file's path or content does, or when another file is the one always loaded. */
export function notesHash(files: SkillFile[], always: string | null): string {
  return createHash("sha256").update(`${hashSkillFiles(files.map((f) => ({ ...f, executable: false })))}\0always\0${always ?? ""}`).digest("hex");
}

/** A name a set can have: its folder on an agent. The same shape as a skill's name. */
export function notesNameProblem(name: string): string | null {
  return SKILL_NAME.test(name) && !(name in {}) && !name.startsWith("_") ? null : "A set's name is lowercase letters, digits and dashes, at most 64 characters";
}

/** A notes set, or every reason these files are not one, in words. `always`: the path of the file that is always loaded, or null. */
export function checkNotesSet(all: SkillFile[], always: string | null): { ok: true; set: NotesSet } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  if (!all.length) return { ok: false, problems: ["A set has at least one file"] };
  if (all.length > NOTES_LIMITS.files || all.some((f) => f.content.length > NOTES_LIMITS.fileBytes) || all.reduce((sum, f) => sum + f.content.length, 0) > NOTES_LIMITS.totalBytes) return { ok: false, problems: [`It is too big: a set of notes is ${NOTES_LIMITS_TEXT}`] };
  const seen = new Map<string, string>();
  for (const file of all) {
    const problem = skillPathProblem(file.path);
    if (problem) problems.push(problem);
    else if (!/\.md$/i.test(file.path)) problems.push(`${file.path}: notes are Markdown files, named .md`);
    const key = file.path.toLowerCase();
    if (seen.has(key)) problems.push(`${file.path}: there are two files with this path${seen.get(key) === file.path ? "" : " (they differ only in capitals)"}`);
    seen.set(key, file.path);
  }
  for (const file of all) {
    const parts = file.path.toLowerCase().split("/");
    for (let depth = 1; depth < parts.length; depth++) if (seen.has(parts.slice(0, depth).join("/"))) problems.push(`${file.path}: ${seen.get(parts.slice(0, depth).join("/"))} is a file, so it cannot also be a folder`);
  }
  if (problems.length) return { ok: false, problems: problems.slice(0, 20) };

  for (const file of all) {
    if (!isTextFile(file.content)) problems.push(`${file.path} is not text. Notes are Markdown`);
    else if (HIDDEN_CHARACTERS.test(file.content.toString("utf8"))) problems.push(`${file.path} has a character that cannot be seen, or that changes the order text is read in`);
    // Nothing in a set is run. A file marked to be run, or that starts like a script, is not a note.
    if (file.executable || file.content.subarray(0, 2).toString("latin1") === "#!") problems.push(`${file.path} is marked to be run, or starts like a script. Notes are read, never run`);
  }
  problems.push(...skillSecrets(all.filter((f) => isTextFile(f.content))).map((p) => `${p}. Notes hold no secrets: every agent that has the set can repeat it`));

  if (always !== null) {
    const file = all.find((f) => f.path === always);
    if (!file) problems.push(`The file that is always loaded, ${JSON.stringify(always.slice(0, 80))}, is not in the set`);
    else if (isTextFile(file.content) && [...file.content.toString("utf8")].length > NOTES_LIMITS.alwaysChars) problems.push(`${always} is always loaded, so it is at most ${NOTES_LIMITS.alwaysChars} characters. It has ${[...file.content.toString("utf8")].length}. Keep the few lines that must never be missed, and put the rest in another file`);
  }
  if (problems.length) return { ok: false, problems: problems.slice(0, 40) };

  const files = all.map((f): NotesFile => ({ path: f.path, bytes: f.content.length, always: f.path === always })).sort((a, b) => a.path.localeCompare(b.path));
  return { ok: true, set: { hash: notesHash(all, always), bytes: files.reduce((sum, f) => sum + f.bytes, 0), files, always } };
}

/** A payload read from JSON, with its files as bytes, or null when it is not one. For the agent's side, and for tests of what the console hands out. */
export function parseNotesPayload(raw: unknown): { payload: NotesPayload; files: SkillFile[] } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as { kind?: unknown; hash?: unknown; set?: unknown; files?: unknown };
  const set = r.set as Partial<NotesPayload["set"]> | null | undefined;
  if (r.kind !== "notes" || typeof r.hash !== "string" || !/^[0-9a-f]{64}$/.test(r.hash) || !set || typeof set !== "object") return null;
  if (typeof set.name !== "string" || notesNameProblem(set.name) || typeof set.id !== "string" || !/^[a-z0-9-]{1,64}$/.test(set.id) || !Number.isInteger(set.version) || (set.version as number) < 1) return null;
  if (set.always !== null && typeof set.always !== "string") return null;
  if (!Array.isArray(r.files) || r.files.length > NOTES_LIMITS.files) return null;
  const files: SkillFile[] = [];
  for (const entry of r.files as Array<Partial<NotesPayloadFile> | null>) {
    if (!entry || typeof entry.path !== "string" || typeof entry.content !== "string") return null;
    files.push({ path: entry.path, executable: false, content: Buffer.from(entry.content, "utf8") });
  }
  return { payload: { kind: "notes", hash: r.hash, set: { name: set.name, id: set.id, version: set.version as number, always: set.always ?? null }, files: (r.files as NotesPayloadFile[]).map((f) => ({ path: f.path, content: f.content })) }, files };
}
