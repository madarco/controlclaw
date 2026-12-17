import { z } from "zod";
import type { SkillCheck, SkillFileData, SkillSourceView } from "./org-skills.schema";

/**
 * Importing a skill from ClawHub or GitHub (docs/features/skills.md, "Importing"). A person names
 * the source by its parts. The server builds every address itself from these parts, so each part is
 * held to a pattern that cannot change the address's host or path shape.
 */

/** A ClawHub handle or slug, a GitHub owner or repository: letters, digits, dots, dashes and underscores. Never `.` or `..`. */
const PART = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;
const part = z.string().regex(PART);
/** A ClawHub version: `1.0.0`, `2.1.0-beta.1`. */
const version = z.string().regex(/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/);
/** A branch, a tag or a commit. May have slashes (`release/2`); never `..`, never an empty part. */
const ref = z
  .string()
  .regex(/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/)
  .max(200)
  .refine((value) => !value.split("/").some((piece) => piece === "." || piece === ".."), "not a branch, tag or commit");
/** The folder of the skill inside the repository: `skills/my-skill`, or empty for the repository's own top. */
const folder = z
  .string()
  .max(300)
  .regex(/^([A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*)?$/)
  .refine((value) => !value.split("/").some((piece) => piece === "." || piece === ".."), "not a folder of the repository");

export const lookupImportInputSchema = z.discriminatedUnion("source", [
  z.object({ source: z.literal("clawhub"), owner: part, slug: part, version: version.optional() }),
  z.object({ source: z.literal("github"), owner: part, repo: part, ref: ref.default("HEAD"), path: folder.default("") }),
]);
export type LookupImportInput = z.input<typeof lookupImportInputSchema>;

export const saveImportInputSchema = z.object({
  previewId: z.string().regex(/^[a-z0-9]{8,40}$/),
  /** The hash of the files the preview showed: what is saved must be exactly those. */
  hash: z.string().regex(/^[a-f0-9]{64}$/),
});

/** One file as ClawHub lists it for a version, and whether what was downloaded is that file. */
export type ImportFileHash = { path: string; sha256: string; matches: boolean };

export type ImportPreview =
  | {
      ok: true;
      /** The preview's id, for Save. Null when the checks found a problem: such an import cannot be saved. */
      id: string | null;
      hash: string | null;
      /** Until when Save takes it. */
      expiresAt: string | null;
      source: SkillSourceView;
      /** The files in full. A file that is not text has no content here: it is listed with its size. */
      files: SkillFileData[];
      /** The files that can be run: executable ones, and scripts. Shown first. */
      runnable: string[];
      /** What was in the archive and is not in the skill, each with why. */
      leftOut: string[];
      warnings: string[];
      check: SkillCheck;
      /** ClawHub's own word on this version: its scan status, each scanner's verdict, and the hash of each file. */
      clawhub: { status: string | null; checkedAt: string | null; scanners: Array<{ name: string; verdict: string }>; files: ImportFileHash[] } | null;
      /** Each file's size in bytes, also of files that are not text. */
      sizes: Record<string, number>;
      /** Each file's SHA-256, for an answer that lists the files without their contents. */
      hashes: Record<string, string>;
      /** With `existing`: the files that are not text and differ from that version, or are in only one of the two. */
      binaryChanged: string[];
      /** The organization already has a skill of this name: its current version, to compare with. Saving adds a version to it. */
      existing: { id: string; version: number; hash: string; files: SkillFileData[] } | null;
    }
  | { ok: false; problems: string[] };

/**
 * A pasted address or reference, read into parts. Only a convenience for the form: the address is
 * never fetched, and the parts go through the same patterns as typed ones.
 * `steipete/github`, `@steipete/github@1.0.0`, `https://clawhub.ai/steipete/skills/github`,
 * `https://github.com/owner/repo/tree/main/skills/x`, `git:owner/repo@ref`.
 */
export function parseImportReference(text: string): LookupImportInput | null {
  const value = text.trim();
  const hub = /^https?:\/\/(?:www\.)?clawhub\.ai\/([^/?#]+)\/skills\/([^/?#]+)/i.exec(value);
  if (hub) return { source: "clawhub", owner: hub[1]!, slug: hub[2]! };
  const tree = /^https?:\/\/github\.com\/([^/?#]+)\/([^/?#]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/?#]+)(?:\/([^?#]*))?)?\/?(?:[?#].*)?$/i.exec(value);
  if (tree) {
    const path = (tree[4] ?? "").replace(/\/+$/, "").replace(/(^|\/)SKILL\.md$/i, "");
    return { source: "github", owner: tree[1]!, repo: tree[2]!, ...(tree[3] ? { ref: tree[3] } : {}), ...(path ? { path } : {}) };
  }
  const git = /^git:([^/@\s]+)\/([^/@\s]+)(?:@(\S+))?$/.exec(value);
  if (git) return { source: "github", owner: git[1]!, repo: git[2]!, ...(git[3] ? { ref: git[3] } : {}) };
  const short = /^@?([^/@\s]+)\/([^/@\s]+)(?:@(\S+))?$/.exec(value);
  if (short) return { source: "clawhub", owner: short[1]!, slug: short[2]!, ...(short[3] ? { version: short[3] } : {}) };
  return null;
}
