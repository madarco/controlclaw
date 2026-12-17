"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { Disclosure, StatusLine } from "@/app/(dashboard)/components/console-ui";
import { AGENT_MCP_BYOC_LINE, AGENT_MCP_HREF, effectiveAgentMcp, type AgentMcpForAgentView, type AgentMcpModeValue } from "../lib/agent-mcp.schema";

const MODE_WORD: Record<AgentMcpModeValue, string> = { off: "off", read: "read only", read_and_request: "read and ask" };

type Choice = "follow" | "read" | "off";
const CHOICES: Array<{ value: Choice; label: string }> = [
  { value: "follow", label: "Follow the organization" },
  { value: "read", label: "Read only" },
  { value: "off", label: "Off" },
];

/**
 * An agent's own "Edit ControlClaw settings" (the agent MCP, docs/plans/controlplane-mcp.md §9), on
 * its Home tab, as a collapsed row. It can only narrow the organization's setting (Firewall page, `AGENT_MCP_HREF`). `initial` and
 * `live={false}` are the demo; the page passes neither and it loads its own state.
 */
export function AgentMcpOverride({
  vmId,
  initial,
  live = true,
  defaultOpen,
  className,
}: {
  vmId: string;
  initial?: AgentMcpForAgentView;
  live?: boolean;
  defaultOpen?: boolean;
  className?: string;
}) {
  const [view, setView] = useState<AgentMcpForAgentView | null>(initial ?? null);
  const [busy, setBusy] = useState<Choice | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!live || initial) return;
    orpc.agentMcp.getForAgent({ vmId }).then(setView, () => setError("Couldn’t load this setting. Reload the page to try again."));
  }, [vmId, live, initial]);

  if (!view)
    return (
      <Disclosure title="Edit ControlClaw settings" className={className} data-testid="agent-mcp-override">
        <p className={error ? "m-0 text-[12.5px] text-block-fg" : "m-0 text-[12.5px] text-ink-2"}>{error ?? "Loading…"}</p>
      </Disclosure>
    );

  const current: Choice = view.override ?? "follow";
  async function choose(choice: Choice) {
    if (!view || choice === current) return;
    setBusy(choice);
    setError(null);
    const override = choice === "follow" ? null : choice;
    try {
      setView(live ? await orpc.agentMcp.setForAgent({ vmId, override }) : { ...view, override, effective: effectiveAgentMcp(view.orgMode, override) });
    } catch {
      setError("Couldn’t change the setting. Try again.");
    } finally {
      setBusy(null);
    }
  }

  const status =
    view.effective === "off"
      ? null
      : view.byoc
        ? { tone: "neutral" as const, text: AGENT_MCP_BYOC_LINE }
        : view.firewallReady === false
        ? { tone: "warn" as const, text: "Update your firewall first. Until then, this agent can’t reach these tools." }
        : !view.configured
          ? { tone: "warn" as const, text: "Update this agent: its settings don’t include these tools yet." }
          : { tone: "ok" as const, text: `This agent has these tools: ${MODE_WORD[view.effective]}.` };

  const choiceLabel = current === "follow" ? `Follows the organization (${MODE_WORD[view.orgMode]})` : CHOICES.find((c) => c.value === current)?.label;
  const meta = status?.tone === "warn" ? `${choiceLabel} · needs an update` : choiceLabel;

  return (
    <Disclosure title="Edit ControlClaw settings" meta={meta} defaultOpen={defaultOpen} className={className} data-testid="agent-mcp-override">
      <p className="m-0 max-w-[72ch] text-[12.5px] text-ink-2">
        Your organization’s setting is <b className="font-medium text-ink">{MODE_WORD[view.orgMode]}</b>
        {view.canManage ? (
          <>
            {" "}
            (
            <Link href={AGENT_MCP_HREF} className="font-medium text-brand hover:underline">
              Firewall page
            </Link>
            )
          </>
        ) : null}
        . You can narrow it for this agent, never widen it. Changes it asks for still need approval on Permission
        requests.
      </p>
      <div className="mt-3 flex flex-wrap gap-2" role="radiogroup" aria-label="Edit ControlClaw settings for this agent">
        {CHOICES.map((c) => (
          <button
            key={c.value}
            type="button"
            role="radio"
            aria-checked={current === c.value}
            disabled={!view.canManage || busy !== null}
            onClick={() => void choose(c.value)}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12.5px] font-medium",
              current === c.value ? "border-brand-border bg-brand-soft text-brand-ink" : "border-line bg-bg-2 text-ink-2 hover:text-ink",
            )}
            data-testid={`agent-mcp-override-${c.value}`}
          >
            {busy === c.value ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
            {c.label}
          </button>
        ))}
      </div>
      {status ? (
        <StatusLine tone={status.tone} className="mt-3">
          {status.text}
        </StatusLine>
      ) : null}
      {error ? <p className="mt-2 text-[12.5px] text-block-fg">{error}</p> : null}
    </Disclosure>
  );
}
