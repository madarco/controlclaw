import type { ModelWeight } from "./included-ai";

/**
 * `off` = never turned on; `starting` = the key is on its way to the firewall; `active` /
 * `exhausted` = in use, with or without budget left this month; `disabled` = the plan has none;
 * `failed` = the key could not be created or delivered.
 */
export type IncludedAiState = "off" | "starting" | "active" | "exhausted" | "disabled" | "failed";

export type IncludedAiView = {
  /** False when the plan includes no tokens or the platform has no gateway configured. */
  available: boolean;
  state: IncludedAiState;
  credentialId: string | null;
  /** The plan's allowance this month. */
  includedTokens: number;
  /**
   * AI credit top-ups this month can spend after the plan's allowance, in weighted tokens: bought,
   * plus what earlier months left (docs/features/ai-usage.md#top-ups). `includedTokens + topupTokens` is what agents can use.
   */
  topupTokens: number;
  usedTokens: number;
  /** When the allowance comes back. Null on a plan whose tokens are given once (Solo). */
  resetsAt: string | null;
  syncedAt: string | null;
  lastError: string | null;
  canEnable: boolean;
  /** How many agents answer with it. Zero while it is on but nobody picked it. */
  agents: number;
  /**
   * ControlClaw's own AI Gateway account has no credit, so the included tokens answer nothing for
   * anybody until it is topped up (docs/ops/ai-gateway-credit.md). Nothing to do with this
   * organisation's allowance, and never shown with a figure from our account attached.
   */
  platformPaused: boolean;
  /**
   * `off` only because the firewall has not reported yet: there is no key, nobody declined one, and
   * the organisation has no provider of its own, so the firewall's first heartbeat creates the key
   * with no click (`onFirewallBeat`). A new organisation is in this state until its first agent
   * starts, and nothing should tell it to turn the included AI on.
   */
  startsAutomatically: boolean;
  models: Array<{ id: string; name: string; weight: ModelWeight | null }>;
};
