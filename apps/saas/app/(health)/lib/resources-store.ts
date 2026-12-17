"use client";

import { useSyncExternalStore } from "react";
import type { AgentResourcesView } from "./health.schema";

/**
 * The last CPU, memory and disk reading of each agent, as the Home tab's meters
 * (`AgentResourceMeters`) got it. The stat cards above them read it here instead of asking the
 * agent a second time.
 */

const latest = new Map<string, AgentResourcesView>();
const listeners = new Set<() => void>();

export function publishResources(vmId: string, view: AgentResourcesView): void {
  latest.set(vmId, view);
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The newest reading for `vmId`, or null until the meters have one. */
export function useLatestResources(vmId: string): AgentResourcesView | null {
  return useSyncExternalStore(
    subscribe,
    () => latest.get(vmId) ?? null,
    () => null,
  );
}
