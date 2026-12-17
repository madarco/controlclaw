"use client";

import { useEffect, useState } from "react";
import { ShieldAlert } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { catalog } from "@/lib/tools/catalog";
import { callTool } from "@/lib/tools/catalog-tool";
import type { ConfirmPreview } from "@/lib/tools/types";
import { useSession } from "@/lib/auth.client";
import { catalogAskFields, type CatalogAskProposal } from "../lib/catalog-asks";

/**
 * The body of an agent's request to run one console tool (docs/plans/mcp-parity.md, "Agent MCP").
 * Everything here is drawn from the stored proposal and the console's own tool, never from text the
 * agent wrote, except its reason, which is shown as what it is. A tool that costs money or loses
 * something says so here first, from the same preview the MCP server gives.
 */

/** Where the person types the code a started change waits for, and what that page is called. */
export const CODE_PAGES: Record<string, { href: string; name: string }> = {
  integrations: { href: "/dashboard/integrations", name: "Integrations" },
  drive: { href: "/dashboard/integrations/drive-folders", name: "Drive folders" },
  channels: { href: "/dashboard/inbound", name: "Channels" },
  models: { href: "/settings/ai-models", name: "AI models" },
  email: { href: "/dashboard/security?type=email", name: "Security rules" },
  kill_switch: { href: "/dashboard", name: "Overview" },
  backups: { href: "/settings/backups", name: "Backups" },
  brain: { href: "/dashboard/brain", name: "Brain" },
  webhooks: { href: "/dashboard/firewall", name: "Firewall" },
};

/** Changes confirmed on the agent's own page, not on a page of their area. */
export const AGENT_PAGE_AREAS = ["agent_update", "meetings"];

type Preview = { state: "none" } | { state: "loading" } | { state: "ready"; preview: ConfirmPreview } | { state: "error" };

export function CatalogAskCard({
  proposal,
  reason,
  preview: given,
  onReady,
}: {
  proposal: CatalogAskProposal;
  reason: string | null;
  /** Demos only: the preview as it would be read. */
  preview?: ConfirmPreview | null;
  /** Approving waits until what approving does has been read. */
  onReady?: (ready: boolean) => void;
}) {
  const tool = catalog.find((t) => t.name === proposal.tool);
  const access = tool?.agent;
  const { data: session } = useSession();
  const memberRole = session?.memberRole ?? null;
  const organizationId = session?.session.activeOrganizationId ?? null;
  const inputKey = JSON.stringify(proposal.input);
  const [preview, setPreview] = useState<Preview>(given ? { state: "ready", preview: given } : given === null || !tool?.confirm ? { state: "none" } : { state: "loading" });

  useEffect(() => {
    if (given !== undefined || !tool?.confirm) {
      onReady?.(!!tool && !given?.refused);
      return;
    }
    if (!memberRole || !organizationId) return;
    // A request filed before the tool's input changed: shown, but not approvable.
    const parsed = tool.input.safeParse(proposal.input);
    if (!parsed.success) {
      setPreview({ state: "error" });
      onReady?.(false);
      return;
    }
    let live = true;
    // Without `confirm`, the tool only reads and says what it would do.
    callTool(tool, orpc as never, parsed.data, { memberRole, organizationId })
      .then((out) => {
        if (!live) return;
        const p = out as { effect?: string; cost?: string | null; refused?: string };
        setPreview({ state: "ready", preview: { effect: p.effect ?? "", cost: p.cost ?? null, refused: p.refused ?? null } });
        onReady?.(!p.refused);
      })
      .catch(() => {
        if (!live) return;
        setPreview({ state: "error" });
        onReady?.(false);
      });
    return () => {
      live = false;
    };
    // The request's input is stored and does not change; reading it again on every session refresh would flicker Approve.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [given, tool, inputKey, memberRole, organizationId, onReady]);

  // What the console read when the agent asked says it in words (names, not ids; "port 8790, path /hooks"):
  // then that is all the card lists. Otherwise the input, without the target and the fixed values.
  const fields = proposal.details?.length ? proposal.details : catalogAskFields(proposal, [access?.target ?? "", ...Object.keys(access?.fixed ?? {})]);
  const box = "rounded-[10px] border border-line bg-bg-2";

  return (
    <div className="mt-3 flex flex-col gap-3" data-testid="catalog-ask">
      {proposal.widening ? (
        <div className="flex items-start gap-2 rounded-[10px] border border-block-border bg-block-soft px-3 py-2 text-[12.5px] text-block-fg" data-testid="catalog-ask-widening">
          <ShieldAlert className="mt-px h-4 w-4 shrink-0" />
          <span>{proposal.agentName} tried to make this change itself. It gives {proposal.target.self ? "it" : proposal.target.name} more than it has now, so it needs your approval.</span>
        </div>
      ) : null}

      <div className={`${box} overflow-x-auto`}>
        <div className="border-b border-line px-[14px] py-2 text-[11px] font-medium uppercase tracking-[0.04em] text-ink-2">
          What it changes · on {proposal.target.self ? `${proposal.target.name} (itself)` : proposal.target.name}
        </div>
        {fields.length ? (
          <dl className="grid grid-cols-[minmax(90px,max-content)_1fr] gap-x-4 gap-y-1 px-[14px] py-2 text-[12.5px]">
            {fields.map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-ink-2">{k}</dt>
                <dd className="font-mono text-[12px] text-ink [overflow-wrap:anywhere]">{v}</dd>
              </div>
            ))}
          </dl>
        ) : null}
      </div>

      {preview.state === "loading" ? <p className="text-[12.5px] text-ink-3">Loading what this change does…</p> : null}
      {preview.state === "error" ? <p className="text-[12.5px] text-block-fg">Couldn’t load what this change does, so you can’t approve it yet. Try again in a moment.</p> : null}
      {preview.state === "ready" ? (
        <div className="flex flex-col gap-1 text-[12.5px]" data-testid="catalog-ask-preview">
          <p className="text-ink">{preview.preview.effect}</p>
          {preview.preview.cost ? <p className="text-ink">{preview.preview.cost}</p> : null}
          {preview.preview.refused ? <p className="text-block-fg">{preview.preview.refused}</p> : null}
        </div>
      ) : null}
      {proposal.codeArea ? (
        <p className="text-[12.5px] text-ink-3">If your firewall asks for a confirmation code, it sends it to you. Enter it on the {AGENT_PAGE_AREAS.includes(proposal.codeArea) ? `${proposal.target.name}’s` : (CODE_PAGES[proposal.codeArea]?.name ?? "console’s")} page. The agent never sees it.</p>
      ) : null}

      {reason ? (
        <div className={`${box} px-[14px] py-3`}>
          <div className="text-[11px] font-medium uppercase tracking-[0.04em] text-ink-2">The agent’s reason (written by the agent)</div>
          <p className="mt-1 whitespace-pre-wrap font-mono text-[12.5px] text-ink [overflow-wrap:anywhere]">{reason}</p>
          <p className="mt-1 text-[11.5px] text-ink-3">A web page, email or document an agent reads can steer it. Approve only if you expected {proposal.agentName} to ask for this.</p>
        </div>
      ) : null}
    </div>
  );
}
