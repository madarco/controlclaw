"use client";

import { useSyncExternalStore } from "react";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { Segmented } from "@/app/(dashboard)/components/console-ui";
import type { AgentQuota } from "../lib/agents.schema";
import { AGENTS_VIEW_KEY, AgentsList, type AgentsView } from "./AgentsList";

/** Pages listening for the choice; `storage` events only reach other tabs. */
const listeners = new Set<() => void>();
/** Where the choice lives when the browser blocks storage: until the page is left. */
let memoryView: AgentsView = "cards";

function readView(): AgentsView {
  try {
    return localStorage.getItem(AGENTS_VIEW_KEY) === "list" ? "list" : "cards";
  } catch {
    return memoryView;
  }
}

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  window.addEventListener("storage", onChange);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("storage", onChange);
  };
}

/**
 * The Agents page's header and list, with the Cards / List switch between them. The choice is kept
 * in this browser (localStorage); the server renders cards, and the stored choice takes over once
 * the page is live, so the two renders agree.
 */
export function AgentsListView({
  initialQuota,
  canManage,
  actions,
  adoption = null,
  sub = "Each one on its own machine, behind the firewall.",
}: {
  initialQuota: AgentQuota | null;
  /** Adopting machines (docs/plans/byoc.md), from the server page. */
  adoption?: import("@/app/(vm)/lib/adopt.schema").AdoptionStateView | null;
  canManage: boolean;
  /** Create several and New agent, from the server page. */
  actions?: React.ReactNode;
  /** The line under the title; a self-hosted console's names the Docker servers the agents run on. */
  sub?: React.ReactNode;
}) {
  const view = useSyncExternalStore(subscribe, readView, () => "cards" as const);
  const choose = (v: AgentsView) => {
    memoryView = v;
    try {
      localStorage.setItem(AGENTS_VIEW_KEY, v);
    } catch {
      // Storage blocked: `memoryView` holds it.
    }
    listeners.forEach((l) => l());
  };
  return (
    <>
      <PageHead
        title="Agents"
        sub={sub}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Segmented
              size="sm"
              value={view}
              onChange={choose}
              data-testid="agents-view"
              options={[
                { value: "cards", label: "Cards", "data-testid": "agents-view-cards" },
                { value: "list", label: "List", "data-testid": "agents-view-list" },
              ]}
            />
            {actions}
          </div>
        }
      />
      <AgentsList initialQuota={initialQuota} canManage={canManage} view={view} adoption={adoption} />
    </>
  );
}
