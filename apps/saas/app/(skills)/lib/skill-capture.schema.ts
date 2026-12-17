import { z } from "zod";
import { SKILL_NAME } from "@controlclaw/templates/skill-names";
import { skillFilesSchema, skillIdSchema, type SkillCheck, type SkillFileData } from "./org-skills.schema";

/**
 * Saving a skill an agent wrote into the organization's skills (docs/features/skills.md, "Saving a
 * skill an agent wrote"). An owner or admin asks one agent for one skill of its own; the agent
 * sends that skill's files; they are kept as a draft and nothing is saved until the person saves.
 */
const vmId = z.string().min(8).max(64);
const name = z.string().regex(SKILL_NAME);
export const startSkillCaptureInputSchema = z.object({ vmId, name, /** A draft that is waiting is replaced. */ replace: z.boolean().optional() });
export const skillCaptureInputSchema = z.object({ vmId });
/** Save from the editor that showed the draft: the files as the person left them, for a new skill or as the next version of `id`. */
export const saveCapturedSkillInputSchema = z.object({ vmId, /** The draft the editor showed: another one that took its place since is not saved or dropped by this. */ draft: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/), id: skillIdSchema.optional(), files: skillFilesSchema, note: z.string().trim().max(200).optional() });

/** What the agent sends for a skill: the request's id, the skill's name, and what the runner read. */
export const skillCaptureBodySchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  skill: name,
  failed: z.boolean().optional(),
  notFound: z.boolean().optional(),
  /** With `notFound`: why (the skill's folder is a link). */
  leftOut: z
    .array(z.unknown())
    .max(200)
    .optional()
    .transform((lines) => (lines ?? []).filter((line): line is string => typeof line === "string").slice(0, 8).map((line) => line.slice(0, 400))),
  observed: z
    .object({
      files: z.array(z.object({ path: z.string().max(300), executable: z.boolean().optional(), content: z.string().max(300_000) })).max(40),
      leftOut: z
        .array(z.unknown())
        .max(200)
        .default([])
        .transform((lines) => lines.filter((line): line is string => typeof line === "string").slice(0, 40).map((line) => line.slice(0, 400))),
    })
    .optional(),
});
export type SkillCaptureBody = z.output<typeof skillCaptureBodySchema>;

/** How long the agent has to send the skill, how long the draft is kept, and how often an agent may be asked. */
export const SKILL_CAPTURE_WAIT_MINUTES = 5;
export const SKILL_CAPTURE_KEEP_MINUTES = 60;
export const SKILL_CAPTURE_GAP_SECONDS = 60;
/** A draft that is open in the editor when its hour ends can still be saved for this long: what the person edited is not lost. */
export const SKILL_CAPTURE_SAVE_GRACE_MINUTES = 120;

/** The draft as it is kept: the files that passed the per-file checks, and what was left out and why. */
export type SkillCaptureDraft = { files: Array<{ path: string; executable: boolean; content: string }>; leftOut: string[] };

/** For an agent's Skills tab. */
export type SkillCaptureView = {
  /** The person looking may ask this agent for a skill now. */
  can: boolean;
  blocked: "not-running" | "old-software" | null;
  /** `asked`: the agent is reading the skill. `ready`: a draft waits. `failed`: no draft; `problems` says why when it is known. */
  state: "none" | "asked" | "ready" | "failed";
  /** The skill that was asked for. */
  name: string | null;
  problems: string[];
};

/** The draft for the editor. */
export type SkillCaptureForEditor = {
  vmId: string;
  /** This draft's id: Save names it. */
  draft: string;
  agent: string;
  name: string;
  files: SkillFileData[];
  /** What the agent or the console left out, and why. Nothing of those files is kept. */
  leftOut: string[];
  check: SkillCheck;
  /** The organization already has a skill of that name: saving makes its next version. */
  existing: { id: string; name: string; title: string; version: number } | null;
};
