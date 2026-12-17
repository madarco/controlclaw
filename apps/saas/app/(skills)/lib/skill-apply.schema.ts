import { z } from "zod";
import type { DirectoryKind, SkillInstallAgentState, SkillInstallProgress } from "@/lib/db/schema/skills";
import type { ApplyCodeHow } from "@/app/(templates)/lib/template-run.schema";

/** Installing a skill of the directory on agents that already run, and removing it (docs/features/skills.md). */

const id = z.string().regex(/^[a-z0-9-]{1,64}$/);
const vmIds = z.array(z.string().min(1).max(64)).min(1).max(100);
export const skillAgentsInputSchema = z.object({ skillId: id });
export const installSkillInputSchema = z.object({ skillId: id, vmIds, /** From one agent’s page: an install of this skill that is open for other agents is not ended to make room. */ leaveOthers: z.boolean().optional() });
export const confirmSkillInstallInputSchema = z.object({ applyId: z.string().min(8).max(64), code: z.string().trim().min(4).max(64) });
export const cancelSkillInstallInputSchema = z.object({ applyId: z.string().min(8).max(64) });
export const removeSkillFromAgentsInputSchema = z.object({ skillId: id, vmIds, evenIfChanged: z.boolean().optional() });

/** One agent on the skill's page. `can`: whether the skill's current version can be installed on it now, and why not. */
export type SkillAgentRow = {
  vmId: string;
  name: string;
  status: string;
  /** What it has of this skill: the current version, an older one, or none. */
  has: "this" | "older" | "none";
  hasVersion: number | null;
  can: "ok" | "has-it" | "not-running" | "old-software";
};

/** An install that is open, or the last one that ended: its results stay on the page. */
export type SkillInstallView = {
  id: string;
  phase: SkillInstallProgress["phase"];
  error: string | null;
  summary: string | null;
  sentVia: string | null;
  expiresAt: string | null;
  attemptsLeft: number | null;
  /** It went through with no code, because nobody is approved on a channel. */
  noCode: boolean;
  /** The version that was installed. */
  version: number | null;
  at: string;
  agents: Array<{ vmId: string; name: string; state: SkillInstallAgentState; why: string | null }>;
};

export type SkillAgentsView = {
  canManage: boolean;
  kind: DirectoryKind;
  /** The skill's current version: what an install installs. */
  version: number;
  /** The skill was imported from outside the organization: said where it is installed. */
  imported: boolean;
  /** What pressing Install will do about the code, as the firewall last reported. Null for someone who cannot install. */
  codeHow: ApplyCodeHow | null;
  agents: SkillAgentRow[];
  install: SkillInstallView | null;
};

/** How the card names the thing: a skill, or a set of shared notes. */
export const ON_AGENTS_WORDS: Record<DirectoryKind, { it: string; this: string; a: string }> = {
  skill: { it: "the skill", this: "this skill", a: "a skill" },
  notes: { it: "the notes", this: "these notes", a: "shared notes" },
};

export const INSTALL_CODE_NOTE_NOTES: Record<ApplyCodeHow, string> = {
  code: "Installing asks for a confirmation code, sent to you over your chat channel. One code covers all the agents you picked.",
  nobody: "Nobody in your organization is approved on a chat channel, so no confirmation code can be sent. The agents add the notes as soon as they are ready.",
  "firewall-old": "Agents accept shared notes only with a confirmation code. Your firewall’s software can’t send one for notes yet. Removing works now.",
  "firewall-off": "Agents accept shared notes only with a confirmation code from your firewall, which isn’t responding. Check it on the Firewall page.",
};

export const INSTALL_CODE_NOTE: Record<ApplyCodeHow, string> = {
  code: "Installing asks for a confirmation code, sent to you over your chat channel. One code covers all the agents you picked.",
  nobody: "Nobody in your organization is approved on a chat channel, so no confirmation code can be sent. The agents install it as soon as they are ready.",
  "firewall-old": "Agents install a skill only with a confirmation code. Your firewall’s software can’t send one for a skill yet. Removing works now.",
  "firewall-off": "Agents install a skill only with a confirmation code from your firewall, which isn’t responding. Check it on the Firewall page.",
};

/** What one agent's place in an install reads as. */
export const INSTALL_AGENT_LABEL: Record<SkillInstallAgentState, string> = {
  asked: "Getting ready",
  prepared: "Ready, waiting for the code",
  installing: "Installing",
  installed: "Installed",
  kept: "Kept the copy it had: not replaced",
  failed: "Not installed",
  "no-answer": "Didn’t answer, left out",
};
