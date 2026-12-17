"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Server } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { StatusPill } from "@/app/(dashboard)/components/StatusPill";
import type { AgentMcpServersView } from "../lib/mcp-servers.schema";
import { ChangeHistory, PendingNote } from "./ConnectorBits";
import { McpToolList, mcpStatusLine, signInLabel } from "./McpServersPanel";
import { useMcpServerChange } from "./useMcpServerChange";

const POLL_ACTIVE_MS = 3_000;
const POLL_IDLE_MS = 20_000;

/**
 * One agent's MCP servers, on its Integrations tab: which of the organization's servers it has.
 * Adding a server is an organization-level act and stays on the Integrations page.
 */
export function AgentMcpServersPanel({ initial, live = true }: { initial: AgentMcpServersView; live?: boolean }) {
  const [view, setView] = useState<AgentMcpServersView>(initial);
  const lastPendingId = useRef<string | null>(initial.pending?.id ?? null);

  const refresh = useCallback(async () => {
    if (!live) return view;
    try {
      const fresh = await orpc.mcpServers.listAgent({ vmId: initial.vm.id });
      setView(fresh);
      return fresh;
    } catch (error) {
      console.error("mcpServers.listAgent failed", error);
      return view;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, initial.vm.id]);

  const change = useMcpServerChange({ live, initial: initial.pending, onSettled: () => refresh() });
  const { tracking, state } = change;

  useEffect(() => {
    if (!live) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const loop = async () => {
      if (stopped) return;
      const fresh = await refresh();
      if (stopped) return;
      timer = setTimeout(loop, fresh.pending ? POLL_ACTIVE_MS : POLL_IDLE_MS);
    };
    timer = setTimeout(loop, POLL_ACTIVE_MS);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [live, refresh]);

  useEffect(() => {
    if (view.pending && view.pending.id !== lastPendingId.current) {
      lastPendingId.current = view.pending.id;
      change.setTracking(view.pending);
    }
    if (!view.pending) lastPendingId.current = null;
  }, [view.pending]); // eslint-disable-line react-hooks/exhaustive-deps

  const codeChange = tracking?.status === "awaiting_code" ? tracking : null;
  const canAct = view.canManage && view.firewall.reachable && view.firewall.supported && !tracking;
  const mine = view.servers.filter((s) => s.assigned);
  const spare = view.servers.filter((s) => !s.assigned);

  return (
    <div className="grid grid-cols-1 gap-3" data-testid="agent-mcp-servers-panel">
      <div className="text-[15px] font-semibold text-ink">MCP servers</div>
      {view.servers.length === 0 ? (
        <div className="rounded-xl border border-line bg-surface p-5 text-center text-[13.5px] text-ink-2" data-testid="agent-mcp-servers-empty">
          Your organization has no MCP servers yet.{" "}
          <Link href="/dashboard/integrations?source=mcp" className="font-medium underline">
            Add one on Integrations
          </Link>
          .
        </div>
      ) : (
        [
          { title: "Servers this agent uses", list: mine, on: true },
          { title: "Also in the organization", list: spare, on: false },
        ]
          .filter((g) => g.list.length > 0)
          .map((g) => (
            <div key={g.title} className="grid grid-cols-1 gap-2">
              <div className="text-sm font-semibold text-ink-2">{g.title}</div>
              {g.list.map((s) => {
                const line = mcpStatusLine(s);
                const usable = s.state === "active" || s.state === "reauth_required";
                return (
                  <div key={s.id} className="grid gap-2 rounded-xl border border-line bg-surface p-3.5" data-testid={`agent-mcp-server-${s.name}`}>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                      <Server className="h-4 w-4 shrink-0 text-ink-2" />
                      <div className="min-w-0 flex-1 basis-[10rem]">
                        <div className="truncate text-[13.5px] font-semibold text-ink">{s.name}</div>
                        <div className="truncate text-[12.5px] text-ink-2">
                          {s.host} · {signInLabel(s)}
                        </div>
                      </div>
                      <StatusPill tone={line.tone} dot={false} className="text-[11.5px]">
                        {line.text}
                      </StatusPill>
                      <Button
                        size="sm"
                        variant={g.on ? "outline" : "default"}
                        disabled={!canAct || !usable}
                        onClick={() =>
                          void change.start(() => orpc.mcpServers.assign({ serverId: s.id, vmId: view.vm.id, on: !g.on }), g.on ? "Removing it from this agent…" : "Adding it to this agent…", {
                            serverId: s.id,
                            name: s.name,
                            vmId: view.vm.id,
                            kind: g.on ? "unassign" : "assign",
                          })
                        }
                        data-testid={`agent-mcp-server-toggle-${s.name}`}
                      >
                        {g.on ? "Remove access" : "Give access"}
                      </Button>
                    </div>
                    <McpToolList server={s} />
                  </div>
                );
              })}
            </div>
          ))
      )}

      {tracking && !codeChange && <PendingNote note={state.note} />}
      {state.error && !tracking ? (
        <div className="rounded-xl border border-block-border bg-block-soft px-4 py-3 text-[13.5px] text-block-fg" data-testid="agent-mcp-servers-error">
          {state.error}
        </div>
      ) : null}
      <ChangeHistory recent={view.recent} testId="agent-mcp-servers-history" />
      <ConfirmCodeDialog change={codeChange} state={state} sender="Your agent" onSubmit={change.confirm} onCancel={() => void change.cancel()} />
    </div>
  );
}
