import { z } from "zod";
import { HIDDEN_CHARACTERS } from "@controlclaw/templates/ids";
import type { NotesFile } from "@controlclaw/templates/notes-directory";
import { NOTES_LIMITS, SKILL_DIRECTORY_LIMITS, SKILL_NAME } from "@controlclaw/templates/skill-names";

/**
 * Shared notes (docs/features/shared-notes.md): sets of Markdown an organization writes once and
 * its agents search. Shared by the pages and the server. What a set has to pass is decided by one
 * check on the server (`checkNotesSet`), which answers with every problem in words; the bounds here
 * only keep a request from being absurd.
 */

export const NOTES_ID = /^nts-[a-z0-9]{8,40}$/;
export const notesIdSchema = z.string().regex(NOTES_ID);

/** The limits the server applies, for the pages to say. */
export const NOTES_FILES = NOTES_LIMITS.files;
export const NOTES_FILE_KB = NOTES_LIMITS.fileBytes / 1024;
export const NOTES_TOTAL_MB = NOTES_LIMITS.totalBytes / 1_000_000;
export const NOTES_ALWAYS_CHARS = NOTES_LIMITS.alwaysChars;
export const NOTES_SETS = NOTES_LIMITS.sets;
export const NOTES_UPLOAD_MB = SKILL_DIRECTORY_LIMITS.uploadBytes / (1024 * 1024);

/** One file of a set between a page and the server: always text. */
export type NotesFileData = { path: string; content: string };

const plain = (max: number, what: string) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((v) => !/[\r\n\t<>]/.test(v) && !HIDDEN_CHARACTERS.test(v) && !/https?:\/\/|www\./i.test(v), `${what} is one line of plain text, with no link`);

/** A set's name: its folder on an agent. Checked in words by the server; this is the shape. */
export const notesNameSchema = z.string().trim().regex(SKILL_NAME, "Lowercase letters, digits and dashes, at most 64 characters");
export const notesTitleSchema = plain(60, "The title").refine((v) => v.length > 0, "Give the set a title");
export const notesDescriptionSchema = plain(300, "The description");

const fileSchema = z.object({ path: z.string().min(1).max(300), content: z.string().max(NOTES_LIMITS.fileBytes + 1024) });
export const notesFilesSchema = z.array(fileSchema).min(1).max(NOTES_LIMITS.files + 20);

export const checkNotesInputSchema = z.object({ files: notesFilesSchema, always: z.string().max(300).nullable() });
export const saveNotesInputSchema = z.object({
  /** The set this is a new version of. Left out: a new set. */
  id: notesIdSchema.optional(),
  name: notesNameSchema,
  title: notesTitleSchema,
  description: notesDescriptionSchema.optional(),
  files: notesFilesSchema,
  /** The one file that is in every conversation, or null. */
  always: z.string().max(300).nullable(),
  /** What changed, for the next version of a set. */
  note: plain(200, "The note").optional(),
  origin: z.enum(["editor", "upload"]).default("editor"),
});
export type SaveNotesInput = z.input<typeof saveNotesInputSchema>;
export const uploadNotesInputSchema = z.object({ name: z.string().min(1).max(200), data: z.string().min(1).max(Math.ceil((SKILL_DIRECTORY_LIMITS.uploadBytes * 4) / 3) + 16) });
export const notesInputSchema = z.object({ id: notesIdSchema });

export type NotesChecked = { hash: string; bytes: number; files: NotesFile[]; always: string | null };
export type NotesCheck = { ok: true; set: NotesChecked } | { ok: false; problems: string[] };
export type NotesSaved = { ok: true; id: string; version: number } | { ok: false; problems: string[] };
/** An upload, unpacked and checked: the files for the editor, what was left out of the zip, and what the check said. */
export type NotesUploaded = { ok: true; files: NotesFileData[]; dropped: string[]; check: NotesCheck } | { ok: false; problems: string[] };

export type NotesListItem = {
  id: string;
  name: string;
  title: string;
  description: string | null;
  version: number;
  hash: string;
  fileCount: number;
  /** The set has a file that is in every conversation. */
  hasAlways: boolean;
  bytes: number;
  /** How many agents it was put on. */
  agents: number;
  /** Every new agent of the organization starts with it. */
  forNewAgents: boolean;
  updatedAt: string;
  updatedBy: string | null;
};

export type NotesDetail = NotesListItem & {
  files: NotesFileData[];
  summary: NotesFile[];
  always: string | null;
  note: string | null;
  onAgents: Array<{ vmId: string; name: string; state: "asked" | "installed" | "kept" | "failed" | "removed" | "deleted" | "unsupported" | "not-new"; version: number | null; at: string }>;
};

export const shortHash = (hash: string) => hash.slice(0, 12);

/** The files a new set starts from in the editor. */
export const STARTER_NOTES: NotesFileData[] = [{ path: "notes.md", content: "# What every agent should know\n\nWrite it here, in plain words: products and prices, who is who, house rules.\n" }];
