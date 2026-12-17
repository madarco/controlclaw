import { z } from "zod";
import { reportSchema } from "@/app/(templates)/lib/template-run.schema";
import { skillIdSchema } from "./org-skills.schema";
import { skillNameSchema } from "./skills.schema";

/** Skills of the directory on agents (docs/features/skills.md). Shared by the pages and the server. */

/** One skill a new agent starts with, pinned to a version. Also what `agent_batch.skills` holds. */
export type StartSkill = { /** Left out: a skill. */ kind?: "skill" | "notes"; name: string; source: "organization" | "controlclaw"; skillId: string | null; versionId: string | null; hash: string };

/** The same, for the New agent dialog to list before Create. */
export type StartSkillView = { /** A skill, or a set of shared notes. */ kind: "skill" | "notes"; id: string; name: string; title: string; versionId: string; version: number; fileCount: number; runnable: number; /** ControlClaw settings steps the skill sets: Create is the confirmation for them. */ settings: number };

/** The version ids of the skills the dialog showed, sent with Create: exactly those are confirmed, or nothing is created. */
export const shownStartSkillsSchema = z.array(z.string().regex(/^[a-z0-9]{8,40}$/)).max(40);

export const setSkillDefaultInputSchema = z.object({ id: skillIdSchema, on: z.boolean() });
export const removeSkillInputSchema = z.object({ vmId: z.string().min(1).max(64), name: skillNameSchema, evenIfChanged: z.boolean().optional() });
export type RemoveSkillInput = z.infer<typeof removeSkillInputSchema>;

/**
 * A new agent's report on the skills it started with: one runner report per skill, the same
 * metadata a template's report carries (step ids, kinds, statuses, one of a fixed list of messages).
 */
export const skillsStartReportSchema = z.object({
  kind: z.literal("skills"),
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  /** The agent took none: its box is not new (no born stamp, or it came up after the window). */
  notNew: z.boolean().optional(),
  /** An agent that already runs: it holds the skill's files and waits for its firewall's ticket (skill-apply.server.ts). */
  prepared: z.boolean().optional(),
  /** With `prepared`: the agent's copy is not the one it was given, and the install would overwrite its changes. */
  changed: z.boolean().optional(),
  skills: z.array(z.object({ payload: z.string().regex(/^(sks|snt)-[a-z0-9]{8,40}$/), missing: z.boolean().optional(), broken: z.boolean().optional(), /** Notes on an agent whose disk is locked. */ locked: z.boolean().optional(), report: reportSchema.optional() })).max(40),
});
export type SkillsStartReport = z.output<typeof skillsStartReportSchema>;
