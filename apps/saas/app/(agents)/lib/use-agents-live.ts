"use client";

import { useEffect, useState } from "react";
import { orpc } from "@/lib/orpc.client";
import type { AgentLiveView } from "./agent-live.server";

/** How often the agents' activity is read again. */
export const LIVE_POLL_MS = 60_000;

/**
 * The organization's agents as `agents.live` reads them (what each is doing, its last action, the
 * health check's unreachable ones), read now and every minute while the tab is visible. The Agents
 * list and an agent's own page both use it, so their status says the same thing. A failed read keeps
 * the last one: these are extras on a page that is already on screen. `enabled` false (a demo page)
 * reads nothing.
 */
export function useAgentsLive(enabled = true): AgentLiveView {
  const [live, setLive] = useState<AgentLiveView>({ byVm: {}, unreachable: [] });
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    const read = () => {
      if (document.visibilityState === "hidden") return;
      orpc.agents
        .live()
        .then((v) => !stopped && setLive(v))
        .catch((error) => console.error("Failed to load the agents' activity", error));
    };
    read();
    const id = setInterval(read, LIVE_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(id);
    };
  }, [enabled]);
  return live;
}
