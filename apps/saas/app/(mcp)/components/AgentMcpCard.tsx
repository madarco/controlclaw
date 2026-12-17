"use client";

import { useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { ChoiceCards, Disclosure, StatusLine } from "@/app/(dashboard)/components/console-ui";
import { AGENT_MCP_BYOC_LINE, type AgentMcpModeValue, type AgentMcpView } from "../lib/agent-mcp.schema";

const OPTIONS: Array<{ mode: AgentMcpModeValue; label: string; detail: string }> = [
  { mode: "off", label: "Off", detail: "Agents can’t read ControlClaw settings or ask to change them." },
  { mode: "read", label: "Read", detail: "Agents can read their own and each other’s settings: models, channels, apps and rules. Never keys or secrets." },
  {
    mode: "read_and_request",
    label: "Read and ask",
    detail: "Agents can also ask for changes. They can ask to stop, restart, resize or back up an agent, or to change their own internet access rules. They can ask to give an agent an app or a Drive folder. Each request is a card on Permission requests that you approve or deny. Changes an agent makes to itself apply at once, with your role, if they only narrow what it has. Examples: stopping or restarting itself, its own emergency stop, a backup of itself, a stricter internet rule.",
  },
];

function readiness(view: AgentMcpView): { tone: "ok" | "warn" | "neutral"; text: string } | null {
  if (view.mode === "off") return null;
  if (view.byoc) return { tone: "neutral", text: AGENT_MCP_BYOC_LINE };
  if (view.firewallReady === null) return { tone: "neutral", text: "Your agents get these tools once they run behind your firewall." };
  if (!view.firewallReady) return { tone: "warn", text: "Update your firewall first. Until then, agents can’t reach these tools." };
  if (view.agentsReady < view.agents)
    return { tone: "warn", text: `${view.agentsReady} of ${view.agents} agents have these tools. Update the others from their pages.` };
  return { tone: "ok", text: "Every agent has these tools." };
}

/**
 * Firewall page → "Agents can edit ControlClaw settings" (`AGENT_MCP_HREF`; in code it is still the
 * agent MCP, docs/plans/controlplane-mcp.md §9). Owners and admins choose; anyone else sees it.
 * A collapsed row like Support access; a link to `AGENT_MCP_HREF` opens it.
 * `live={false}` is the demo: nothing is called.
 */
export function AgentMcpCard({
  initial,
  live = true,
  defaultOpen,
  className,
}: {
  initial: AgentMcpView;
  live?: boolean;
  defaultOpen?: boolean;
  className?: string;
}) {
  const [view, setView] = useState(initial);
  const [busy, setBusy] = useState<AgentMcpModeValue | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ready = readiness(view);
  const disabled = !view.canManage || busy !== null;

  async function choose(mode: AgentMcpModeValue) {
    if (mode === view.mode) return;
    setBusy(mode);
    setError(null);
    try {
      setView(live ? await orpc.agentMcp.set({ mode }) : { ...view, mode });
    } catch {
      setError("Couldn’t change the setting. Try again.");
    } finally {
      setBusy(null);
    }
  }

  const label = OPTIONS.find((option) => option.mode === view.mode)?.label ?? view.mode;

  return (
    <Disclosure
      id="agent-settings"
      title="Agents can edit ControlClaw settings"
      meta={ready?.tone === "warn" ? `${label} · needs an update` : label}
      defaultOpen={defaultOpen}
      className={className}
      data-testid="agent-mcp-card"
    >
      <div className="flex flex-col gap-3">
        <p className="m-0 max-w-[72ch] text-[12.5px] text-ink-2">
          Agents can read how ControlClaw is set up for them and ask for changes. Every change that gives them
          more waits for an owner or admin to approve it on{" "}
          <Link href="/dashboard/requests" className="font-medium text-brand hover:underline">
            Permission requests
          </Link>
          .
        </p>
        <ChoiceCards
          name="agent-mcp"
          value={view.mode}
          disabled={disabled}
          onChange={(mode) => void choose(mode)}
          aria-label="Agents can edit ControlClaw settings"
          data-testid="agent-mcp-choices"
          options={OPTIONS.map((option) => ({
            value: option.mode,
            title: option.label,
            text: option.detail,
            badge: busy === option.mode ? <Loader2 className="h-3.5 w-3.5 animate-spin text-ink-2" /> : undefined,
            "data-testid": `agent-mcp-${option.mode}`,
          }))}
        />

        {ready ? (
          <StatusLine tone={ready.tone} data-testid="agent-mcp-readiness">
            {ready.text}
          </StatusLine>
        ) : null}
        {!view.canManage ? <p className="m-0 text-[12px] text-ink-2">Only owners and admins can change this.</p> : null}
        {error ? <p className="m-0 text-[12.5px] text-block-fg">{error}</p> : null}
      </div>
    </Disclosure>
  );
}
