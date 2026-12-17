import type { AgentHereView } from "./adopted";
import { z } from "zod";
import { isReservedAgentSlug } from "@/app/(agents)/lib/agents.schema";

/** Schemas for adopting a firewall and agents the console did not create (docs/plans/byoc.md). */

export const pagesAddressSchema = z.object({
  name: z
    .string()
    .trim()
    .toLowerCase()
    .min(1, "Type the address")
    .max(253)
    .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/, "A hostname or an IPv4 address, with no port and no https://")
    .describe("Where browsers reach the firewall's pages over HTTPS: a hostname (fw.example.com) or an IPv4 address, no port"),
});

export const adoptAgentSchema = z.object({
  name: z.string().trim().min(1, "Give your agent a name").max(63, "Name must be 63 characters or fewer").describe("The agent's name, as people see it"),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .min(1, "Pick a short name")
    .max(63)
    .regex(/^[a-z0-9][a-z0-9-]*$/, "Use lowercase letters, numbers and dashes; start with a letter or number")
    .refine((s) => !isReservedAgentSlug(s), { message: "Firewall, brain and pool names are reserved." })
    .describe("A short unique name: lowercase letters, numbers and dashes"),
  /** Filled by the agents' MCP with the agent that asked; ignored by the console. */
  requestedBy: z.string().max(64).optional().describe("Left out"),
});
export type AdoptAgentInput = z.infer<typeof adoptAgentSchema>;

export const pairCodeSchema = z.object({ vmId: z.string().min(1).max(64), commandId: z.string().min(1).max(64) });
export const removeFirewallSchema = z.object({
  withAgents: z.boolean().optional().describe("Also remove the agents you run behind it. Without it, a firewall that has some is refused."),
});
/** Filled by the agents' MCP with the agent that asked; ignored by the console. */
export const approvePairedSchema = z.object({ requestedBy: z.string().max(64).optional().describe("Left out") });
export const agentIdSchema = z.object({ vmId: z.string().min(1).max(64).describe("The agent you run, from agents_list") });

export type AdoptCodeView = { code: string; expiresAt: string; command: string; consoleUrl: string };
/**
 * `command` is for an agent on another machine (`--mode remote`), with the code. `firewallAddress` is
 * null when the console does not know where the firewall's pairing port is: `command` then has the
 * placeholder `FIREWALL-ADDRESS`. `here` says what to do for an OpenClaw on the firewall's own machine,
 * which pairs with no code (or cannot pair, beside an `install.sh` firewall).
 */
export type AdoptAgentView = { vmId: string; name: string; commandId: string; command: string; here: AgentHereView; firewallAddress: string | null };
export type PairCodeState =
  | { state: "waiting" }
  | { state: "ready"; code: string; expiresAt: string | null }
  | { state: "shown" }
  | { state: "failed"; message: string }
  | { state: "paired" };

/** What the Agents page and the Firewall page need to offer the two Add flows. */
export type AdoptionStateView = {
  /** The organization's firewall: none, one ControlClaw created, or one it runs. */
  firewall: "none" | "created" | "adopted";
  /** An adopted firewall an owner or admin confirmed (This is my machine). */
  confirmed: boolean;
  /** The organization has agents ControlClaw created (all created or all adopted). */
  hasCreatedAgents: boolean;
  consoleUrl: string;
  /** Where `controlclaw connect` reaches the firewall's pairing endpoint, when known. Owners and admins only. */
  pairUrl: string | null;
  /** An adopted firewall: what to do for an OpenClaw on its own machine (`agentHereView`). Null otherwise. */
  here: AgentHereView | null;
  canManage: boolean;
  /** This console adopts machines (`BYOC_ENABLED`, `lib/byoc.ts`): the Add flows are offered. */
  enabled: boolean;
  /**
   * Agents the firewall paired itself beyond the plan's included ones, waiting for an owner or admin
   * to add them (each a line on the bill: `perAgent` a month). Null when there are none, or for a member.
   */
  waiting: { count: number; perAgent: number | null; currency: string } | null;
  /** Agents the firewall paired itself that the plan has no room for (F3: often one that paired again). */
  notAdded: number;
};
