"use client";

import { ExternalLink } from "lucide-react";
import { OpenScreenButton } from "./OpenScreenButton";

/**
 * The agent's live browser. It opens in a tab of its own on the box (`OpenScreenButton`); this panel
 * is what `/dashboard/agents/[id]/browser` shows around that button, so a link or a bookmark to the
 * page still leads somewhere.
 */

export interface AgentBrowserPanelProps {
  vmId: string;
  /** Shown in the copy. */
  agentName: string;
  /** Where the tab opens, shown so nobody is surprised by a new address. */
  hostname: string;
  /** False when the box is off, booting or broken — there is nothing to connect to. */
  reachable?: boolean;
}

export function AgentBrowserPanel({ vmId, agentName, hostname, reachable = true }: AgentBrowserPanelProps) {
  return (
    <div className="rounded-[14px] border border-line bg-surface p-6 md:p-8" data-testid="agent-browser-panel">
      {reachable ? (
        <>
          <p className="max-w-[70ch] text-[13.5px] text-ink-2">
            This is the browser {agentName} uses. It opens in a new tab on{" "}
            <span className="break-words font-mono text-[12.5px] text-ink">{hostname}</span>. Sites you sign in to there stay
            signed in, and the agent uses the same window.
          </p>
          <OpenScreenButton vmId={vmId} variant="brand" className="mt-4" data-testid="agent-browser-open">
            Open the browser
            <ExternalLink className="h-3.5 w-3.5" />
          </OpenScreenButton>
        </>
      ) : (
        <p className="text-[13.5px] text-ink-2" data-testid="agent-browser-empty">
          {agentName} is not running, so there is no browser to open. Start the agent first.
        </p>
      )}
    </div>
  );
}
