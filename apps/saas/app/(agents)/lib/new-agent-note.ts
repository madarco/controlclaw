import type { AgentQuota } from "./agents.schema";

/**
 * The line under the New agent tile when it cannot say "Ready in about a minute": a self-hosted
 * console missing a setting every create needs (docs/features/self-hosted.md). The dialog names it.
 * A plain module, so the Overview (a server component) and the Agents list (a client one) share it.
 */
export function newAgentTileNote(quota: AgentQuota | null | undefined): string | undefined {
  return quota?.reason === "console_setup" ? "A console setting is missing. Open to see which." : undefined;
}
