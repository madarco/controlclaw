"use client";

import { createContext, useContext } from "react";

/**
 * What client components need to know about a self-hosted console (`SELF_HOSTED=true`,
 * docs/features/self-hosted.md). `SELF_HOSTED` is read at run time on the server, never baked into
 * the bundle, so a server layout reads it and hands it down here.
 *
 * Outside the provider both are false, which is what the cloud gets everywhere.
 */
type SelfHostedValue = {
  selfHosted: boolean;
  /** A self-hosted console with no email set up: links that would be emailed are in its log. */
  linksInLog: boolean;
  /** This console creates agents in Docker (`lib/docker-agents.ts`): a self-hosted console's, unless turned off. */
  dockerAgents: boolean;
};

const SelfHostedContext = createContext<SelfHostedValue>({ selfHosted: false, linksInLog: false, dockerAgents: false });

export function SelfHostedProvider({ selfHosted, linksInLog = false, dockerAgents = false, children }: { selfHosted: boolean; linksInLog?: boolean; dockerAgents?: boolean; children: React.ReactNode }) {
  return (
    <SelfHostedContext.Provider value={{ selfHosted, linksInLog: selfHosted && linksInLog, dockerAgents: selfHosted && dockerAgents }}>
      {children}
    </SelfHostedContext.Provider>
  );
}

export function useSelfHosted(): boolean {
  return useContext(SelfHostedContext).selfHosted;
}

export function useDockerAgents(): boolean {
  return useContext(SelfHostedContext).dockerAgents;
}

export function useLinksInLog(): boolean {
  return useContext(SelfHostedContext).linksInLog;
}
