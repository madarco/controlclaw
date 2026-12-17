import { z } from "zod";
import { BATCH_MAX_ROWS } from "@/app/(agents)/lib/agent-batch";
import { reasonSchema } from "./settings-change";
import { timeZoneSchema } from "@/app/(templates)/lib/template-run.schema";

/**
 * What an agent may ask for about agents and templates over the agent MCP
 * (docs/features/mcp.md, "Agents and templates"): create an agent from a template, create several,
 * apply a template to a running agent. Client-safe: the request card reads the stored proposal,
 * and the server validates and carries it out.
 *
 * A proposal holds references and the agent's own words, never a template's content: which
 * template (its id and the hash it had when the agent asked), the rows, the target. What the card
 * shows about the template is read from the console's own copy when the card is opened, and the
 * hash is compared again when a person approves.
 */

const templateId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/).describe("A template id from templates_list");
/** Written by the agent: bounded here, checked again by the same rules as the console's own dialog. */
const agentRow = z.object({
  name: z.string().trim().min(1).max(63).describe("The new agent's name"),
  subdomain: z.string().trim().toLowerCase().max(63).optional().describe("The first part of its address; made from the name when left out"),
  note: z.string().trim().max(200).optional().describe('One line about the agent, e.g. "for Anna, sales". The template can use it in the new agent\'s instructions.'),
});

/** The same field `agents_create` takes: the new agents' time zone, for the template's instructions and schedules. */
const timeZone = timeZoneSchema.optional().describe('The new agent\'s time zone, an IANA name such as "Europe/Rome". The approver\'s own when left out.');
export const requestAgentCreateSchema = agentRow.extend({ template: templateId, timeZone, reason: reasonSchema.describe("Why this agent is needed, in one or two sentences. The owner reads it.") });
export const requestAgentsCreateSchema = z.object({
  template: templateId,
  agents: z.array(agentRow).min(2).max(BATCH_MAX_ROWS).describe(`2 to ${BATCH_MAX_ROWS} agents, all from the one template`),
  timeZone,
  reason: reasonSchema.describe("Why these agents are needed, in one or two sentences. The owner reads it."),
});
export const requestTemplateApplySchema = z.object({
  template: templateId,
  agentId: z.string().min(1).optional().describe("The agent to apply it to, from agents_list; yourself when left out"),
  reason: reasonSchema.describe("Why, in one or two sentences. The owner reads it."),
});

export type AgentAskTemplate = { id: string; name: string; hash: string; org: boolean };
export type AgentAskRow = { name: string; slug: string; note?: string };

export type AgentAskProposal =
  | {
      family: "agent_create" | "agent_batch";
      template: AgentAskTemplate;
      rows: AgentAskRow[];
      /** The time zone the agent asked for; the approver's browser's when absent. */
      timeZone?: string;
      /** The agent that asked. */
      agentName: string;
      /** Set when it was approved: what was started. */
      result?: { agentId?: string; batchId?: string };
    }
  | {
      family: "template_apply";
      template: AgentAskTemplate;
      target: { id: string; name: string; self: boolean };
      agentName: string;
      result?: { previewAsked: true };
    };

export const AGENT_ASK_FAMILIES = ["agent_create", "agent_batch", "template_apply"] as const;
export function isAgentAsk(proposal: unknown): proposal is AgentAskProposal {
  return !!proposal && typeof proposal === "object" && (AGENT_ASK_FAMILIES as readonly string[]).includes((proposal as { family?: unknown }).family as string);
}

/**
 * Taken out of everything an agent writes on a card (names, notes, its reason) before it is
 * stored: the characters that turn text around (the bidi embeddings, overrides and isolates), the
 * zero-width space and the byte order mark. Nothing else: the zero-width joiner and non-joiner
 * are part of how Persian and the Indic scripts are written and of many emoji, and a variation
 * selector picks an emoji's form, so they stay, like every accent and mark.
 */
const HIDDEN = /[\u200B\u202A-\u202E\u2066-\u2069\uFEFF]/g;
export function agentWritten(text: string): string {
  return text.replace(HIDDEN, "");
}

/**
 * The card's title, written by us from the proposal: the template's name and the target's are the
 * console's. A name the agent wrote for a new agent is not in it; it is in the card, labelled.
 */
export function askTitle(p: AgentAskProposal): string {
  if (p.family === "template_apply") return `Apply the template ${p.template.name} to ${p.target.self ? `${p.target.name} (itself)` : p.target.name}`.slice(0, 200);
  if (p.family === "agent_create") return `Create an agent from the template ${p.template.name}`.slice(0, 200);
  return `Create ${p.rows.length} agents from the template ${p.template.name}`.slice(0, 200);
}

/** What the card shows, from the console's own data (`requests.agentAsk`). */
export type AgentAskDetails = {
  family: AgentAskProposal["family"];
  /** Null when the template is gone. `changed`: its files are not the ones the agent asked about. */
  template: {
    id: string;
    name: string;
    org: boolean;
    hash: string;
    changed: boolean;
    description: string | null;
    steps: Array<{ id: string; title: string; kind: string }>;
    todo: Array<{ title: string; why: string | null }>;
    /** For one of the organization's own: everything it runs or writes, as the confirm notice shows it. */
    runs: import("@/app/(templates)/lib/system-templates").OrgTemplateRuns | null;
  } | null;
  /** For a create: each row as the console checks it now, and the plan. */
  rows: Array<{ name: string; slug: string; note: string | null; problem: string | null; warning: string | null }>;
  plan: {
    adds: number;
    remaining: number | null;
    planLabel: string;
    blocked: string | null;
    running: boolean;
    /**
     * What the agents that would be created add to the bill. `extra`: how many of them are beyond
     * the agents the plan's price includes, each billed on top; `perAgent`: that price a month, at
     * the monthly rate, null when it could not be read. Null when the plan has no such price to
     * state (a custom plan).
     */
    cost: { extra: number; perAgent: number | null; currency: string } | null;
  } | null;
  /** For an apply: the agent it would be applied to, and what it has now. */
  target: {
    id: string;
    name: string;
    self: boolean;
    exists: boolean;
    current: string | null;
    blocked: string | null;
    /** What is waiting on that agent now and would be dropped by a new preview: a preview, or a preview with its confirmation code. */
    waiting: "preview" | "code" | null;
  } | null;
};
