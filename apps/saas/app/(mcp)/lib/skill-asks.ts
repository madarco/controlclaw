import { z } from "zod";
import { reasonSchema } from "./settings-change";

/**
 * What an agent may ask for about skills and shared notes over the agent MCP
 * (docs/features/mcp.md, "Skills and shared notes"): install one (or update it) on itself or on
 * other agents of its organization, or remove one. Client-safe: the request card reads the stored
 * proposal, and the server validates and carries it out.
 *
 * A proposal holds references and the agent's own reason, never a file: which skill or set (its
 * id, and the version and hash it had when the agent asked) and which agents. What the card shows
 * about it is read from the console's own copy when the card is opened, and the hash is compared
 * again when a person approves.
 *
 * No ask takes a confirmation code, and the schemas are strict: a `code` an agent sends is refused
 * as an unknown field. The code of an install is sent to a person and typed by a person.
 */

/** As many agents as one confirmation code covers (`APPLY_CODE_MAX_AGENTS`). */
export const SKILL_ASK_MAX_AGENTS = 20;

const itemId = z.string().regex(/^[a-z0-9-]{1,64}$/).describe("The id of a skill or of a set of shared notes, from skills_list");
const agentIds = z.array(z.string().min(1).max(64)).min(1).max(SKILL_ASK_MAX_AGENTS).optional().describe("The agents, from agents_list; yourself when left out");

export const requestSkillInstallSchema = z
  .object({ skill: itemId, agentIds, reason: reasonSchema.describe("Why, in one or two sentences. The owner reads it.") })
  .strict();
export const requestSkillRemoveSchema = z
  .object({ skill: itemId, agentIds, reason: reasonSchema.describe("Why, in one or two sentences. The owner reads it.") })
  .strict();
export const skillReadSchema = z.object({ skill: itemId }).strict();

export type SkillAskItem = { id: string; kind: "skill" | "notes"; name: string; title: string; version: number; hash: string };
export type SkillAskTarget = { id: string; name: string; self: boolean };

export type SkillAskProposal = {
  family: "skill_install" | "skill_remove";
  item: SkillAskItem;
  targets: SkillAskTarget[];
  /** The agent that asked. */
  agentName: string;
  /** Set when it was approved: the install that was started, or how removing went on each agent. */
  result?: { applyId?: string; removed?: Array<{ vmId: string; result: "removed" | "changed" | "failed" }> };
};

export const SKILL_ASK_FAMILIES = ["skill_install", "skill_remove"] as const;
export function isSkillAsk(proposal: unknown): proposal is SkillAskProposal {
  return !!proposal && typeof proposal === "object" && (SKILL_ASK_FAMILIES as readonly string[]).includes((proposal as { family?: unknown }).family as string);
}

const what = (item: Pick<SkillAskItem, "kind">) => (item.kind === "notes" ? "the shared notes" : "the skill");

/** The card's title, written by us from the console's own names: the skill's or set's, and the agents'. */
export function skillAskTitle(p: SkillAskProposal): string {
  const one = p.targets[0];
  const where = p.targets.length === 1 && one ? (one.self ? `${one.name} (itself)` : one.name) : `${p.targets.length} agents`;
  return `${p.family === "skill_install" ? `Install ${what(p.item)} ${p.item.title} on` : `Remove ${what(p.item)} ${p.item.title} from`} ${where}`.slice(0, 200);
}

/** What the card shows, from the console's own data (`requests.skillAsk`). */
export type SkillAskDetails = {
  family: SkillAskProposal["family"];
  /** Null when the skill or set is gone. `changed`: its files are not the ones the agent asked about. */
  item: {
    id: string;
    kind: "skill" | "notes";
    name: string;
    title: string;
    description: string | null;
    version: number;
    changed: boolean;
    files: number;
    /** Files that can be run. Always 0 for notes. */
    runnable: number;
    /** ControlClaw settings the skill's setup sets on each agent, by title. */
    settings: string[];
  } | null;
  /** Each agent as the console sees it now. */
  targets: Array<{
    id: string;
    name: string;
    self: boolean;
    exists: boolean;
    /** What it has of this skill or set now. */
    has: "this" | "older" | "none";
    hasVersion: number | null;
    /** Why approving would not reach this agent, in words for a person. Null: it would. */
    problem: string | null;
  }>;
  /** For an install: what approving does about the confirmation code. Null for a remove, and for someone who cannot install. */
  codeHow: "code" | "nobody" | "firewall-old" | "firewall-off" | null;
};
