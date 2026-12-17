import { z } from "zod";
import { HIDDEN_CHARACTERS } from "@controlclaw/templates/ids";
import type { Todo } from "@controlclaw/templates/schema";
import type { DirectorySkillFile } from "@controlclaw/templates/skill-directory";
import { SKILL_DIRECTORY_LIMITS, SKILL_LIMITS, SKILL_NAME } from "@controlclaw/templates/skill-names";

/**
 * The skills directory (docs/features/skills.md): ControlClaw's skills and the organization's own.
 * Shared by the pages and the server. What a skill has to pass is decided by one check on the
 * server (`checkDirectorySkill`), which answers with every problem in words; the bounds here only
 * keep a request from being absurd.
 */

export const SKILL_ID = /^skl-[a-z0-9]{8,40}$/;
export const skillIdSchema = z.string().regex(SKILL_ID);
export const skillNameParam = z.string().regex(SKILL_NAME);

/** The limits the server applies, for the pages to say. */
export const SKILL_FILES = SKILL_LIMITS.files;
export const SKILL_FILE_KB = SKILL_LIMITS.fileBytes / 1024;
export const SKILL_TOTAL_MB = SKILL_LIMITS.totalBytes / 1_000_000;
export const SKILL_UPLOAD_MB = SKILL_DIRECTORY_LIMITS.uploadBytes / (1024 * 1024);
export const ORG_SKILL_LIMIT = SKILL_DIRECTORY_LIMITS.skills;

/** One file of a skill between a page and the server. A file that is not text travels as base64 and is never shown as text. */
export type SkillFileData = { path: string; executable: boolean; content: string; encoding: "utf8" | "base64" };

// 256 KB as base64 is about 350,000 characters.
const fileSchema = z.object({ path: z.string().min(1).max(300), executable: z.boolean(), content: z.string().max(400_000), encoding: z.enum(["utf8", "base64"]) });
export const skillFilesSchema = z.array(fileSchema).min(1).max(SKILL_LIMITS.files + 20);

export const checkSkillInputSchema = z.object({ files: skillFilesSchema });
export const saveSkillInputSchema = z.object({
  /** The skill this is a new version of. Left out: a new skill. */
  id: skillIdSchema.optional(),
  files: skillFilesSchema,
  // One line of plain text: it is shown on the skill's page, and later next to each version.
  note: z
    .string()
    .trim()
    .max(200)
    .refine((v) => !/[\r\n\t<>]/.test(v) && !HIDDEN_CHARACTERS.test(v) && !/https?:\/\/|www\./i.test(v), "The note is one line of plain text, with no link")
    .optional(),
  origin: z.enum(["editor", "upload", "copy"]).default("editor"),
  /** For a copy: the ControlClaw skill it was copied from. */
  copiedFrom: skillNameParam.optional(),
});
export type SaveSkillInput = z.input<typeof saveSkillInputSchema>;
/** A `SKILL.md` or a zip, as base64. The size is checked again on the bytes. */
export const uploadSkillInputSchema = z.object({ name: z.string().min(1).max(200), data: z.string().min(1).max(Math.ceil((SKILL_DIRECTORY_LIMITS.uploadBytes * 4) / 3) + 16) });
export const skillInputSchema = z.object({ id: skillIdSchema });
export const builtinSkillInputSchema = z.object({ name: skillNameParam });

/** A skill's setup as the pages show it: each settings step with its values, and the to-dos. */
export type SkillSetupView = { steps: Array<{ id: string; title: string; tool: string; values: string }>; todo: Todo[] };

/** What the server found in a set of files. */
export type SkillChecked = { name: string; title: string; description: string | null; category: string | null; hash: string; bytes: number; files: DirectorySkillFile[]; setup: SkillSetupView | null };
export type SkillCheck = { ok: true; skill: SkillChecked } | { ok: false; problems: string[] };
export type SkillSaved = { ok: true; id: string; version: number } | { ok: false; problems: string[] };
/** An upload, unpacked and checked: the files for the editor, what was left out of the zip, and what the check said. */
export type SkillUploaded = { ok: true; files: SkillFileData[]; dropped: string[]; check: SkillCheck } | { ok: false; problems: string[] };

export type SkillListItem = {
  /** The organization's: its id. One of ControlClaw's: null, and it is opened by its name. */
  id: string | null;
  source: "organization" | "controlclaw";
  name: string;
  title: string;
  description: string | null;
  category: string | null;
  /** The organization's: 1, 2, 3 … ControlClaw's: null, it comes with the agent's software. */
  version: number | null;
  hash: string;
  fileCount: number;
  /** Files that can be run. */
  runnable: number;
  todo: number;
  /** One of the skills every agent has. */
  everyAgent: boolean;
  /** The organization's: how many agents it was installed on. ControlClaw's: null. */
  agents: number | null;
  /** Every new agent of the organization starts with it. */
  forNewAgents: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
  /** The organization's: it was imported from somewhere else, not written here. Said on its page and where it is installed. */
  imported: boolean;
  /** The organization's: an agent wrote it and an owner or admin saved it from that agent's Skills tab. The agent's name. */
  fromAgent: string | null;
};

/** Where an imported version came from, as the pages show it (`SkillSource`, with the name of who fetched it). */
type StoredSource = import("@/lib/db/schema/skills").SkillSource;
export type SkillSourceView = (StoredSource extends infer One ? (One extends StoredSource ? Omit<One, "fetchedByUserId"> : never) : never) & { fetchedBy: string | null };
/** What an imported skill is called wherever it is shown or installed. */
export const IMPORTED_WORDS = "Imported, not written by your organization";
/** `ClawHub: steipete/github 1.0.0` or `GitHub: owner/repo, folder, commit abcdef123456`. */
export function sourceWords(s: SkillSourceView): string {
  return s.kind === "clawhub" ? `ClawHub: ${s.owner}/${s.slug} ${s.version}` : `GitHub: ${s.owner}/${s.repo}${s.path ? `, ${s.path}` : ""}, commit ${s.commit.slice(0, 12)}`;
}
/** The page of the source, built here from the checked parts: never an address that was typed. */
export function sourceUrl(source: SkillSourceView): string {
  const part = encodeURIComponent;
  return source.kind === "clawhub" ? `https://clawhub.ai/${part(source.owner)}/skills/${part(source.slug)}` : `https://github.com/${part(source.owner)}/${part(source.repo)}/tree/${part(source.commit)}${source.path ? `/${source.path.split("/").map(part).join("/")}` : ""}`;
}

export type SkillDetail = SkillListItem & {
  bytes: number;
  summary: DirectorySkillFile[];
  setup: SkillSetupView | null;
  files: SkillFileData[];
  /** What whoever saved this version wrote about it. */
  note: string | null;
  /** This version was imported: where from. */
  importedFrom: SkillSourceView | null;
  /** This version was written here, on top of an imported one: which version that was, and its source. */
  importedEarlier: { version: number; source: SkillSourceView } | null;
  /** The agents it was installed on, with how that went. `asked`: the agent has not said yet. `kept`: the agent had changed its copy, which was left. */
  onAgents: Array<{ vmId: string; name: string; state: "asked" | "installed" | "kept" | "failed" | "removed" | "deleted" | "unsupported" | "not-new"; version: number | null; at: string; /** Installed, but the ControlClaw settings it sets were not applied. */ settingsWaiting: boolean }>;
};

export const shortHash = (hash: string) => hash.slice(0, 12);

/** `1.2 KB`, `340 KB`, `1 MB`. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The body of a `SKILL.md` and its front matter, apart: the front matter is shown as a table, not rendered. */
export function splitFrontMatter(text: string): { front: Array<[string, string]>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { front: [], body: text };
  const front: Array<[string, string]> = [];
  for (const line of (match[1] ?? "").split(/\r?\n/)) {
    const pair = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line);
    if (pair) front.push([pair[1]!, (pair[2] ?? "").replace(/^(["'])(.*)\1$/, "$2")]);
    // A line that continues the value above it.
    else if (front.length && /^\s+\S/.test(line)) front[front.length - 1]![1] = `${front[front.length - 1]![1]} ${line.trim()}`.trim();
  }
  return { front, body: text.slice(match[0].length) };
}

/** The file a new skill starts from in the editor. */
export const STARTER_SKILL: SkillFileData[] = [
  {
    path: "SKILL.md",
    executable: false,
    encoding: "utf8",
    content: `---
name: my-skill
description: When the agent should use this skill, in one sentence.
---

# My skill

What to do, step by step. The agent reads this when a task matches the description above.
`,
  },
];
