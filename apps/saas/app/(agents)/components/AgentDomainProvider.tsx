"use client";

import { createContext, useContext } from "react";
import { BUILT_IN_DOMAIN_SUFFIX } from "../lib/agent-domain";

/**
 * The agent domain new boxes get, as the server reads it on this request (`agentDomainSuffix`).
 * `null` on a self-hosted console that has none set yet. Without a provider (the demos), the value
 * built into the bundle, which is what every create form showed before.
 */
const AgentDomainContext = createContext<string | null>(BUILT_IN_DOMAIN_SUFFIX);

export function AgentDomainProvider({ suffix, children }: { suffix: string | null; children: React.ReactNode }) {
  return <AgentDomainContext.Provider value={suffix}>{children}</AgentDomainContext.Provider>;
}

/** What the create forms print after the handle: `.ccl.bot`, or a reminder that none is set. */
export function useAgentDomainLabel(): string {
  const suffix = useContext(AgentDomainContext);
  return suffix ? `.${suffix}` : "(no agent domain set)";
}
