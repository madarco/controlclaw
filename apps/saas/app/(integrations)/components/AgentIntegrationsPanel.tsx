"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { KeyRound, Plug } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { RefreshButton } from "@/app/(channels)/components/ChannelBits";
import type { AgentConnectorsView } from "../lib/connectors.schema";
import { StatusPill } from "@/app/(dashboard)/components/StatusPill";
import { AuthorizeNote, ChangeHistory, FirewallNotice, PendingNote, statusLine } from "./ConnectorBits";
import { useConnectorChange } from "./useConnectorChange";

const POLL_ACTIVE_MS = 3_000;
const POLL_IDLE_MS = 20_000;

/**
 * One agent's Integrations tab: which of the organization's apps it may use. Connecting an app is
 * an organization-level act and stays on the Integrations page; this page only hands them out.
 */
export function AgentIntegrationsPanel({ initial, live = true }: { initial: AgentConnectorsView; live?: boolean }) {
  const [view, setView] = useState<AgentConnectorsView>(initial);
  const lastPendingId = useRef<string | null>(initial.pending?.id ?? null);

  const refresh = useCallback(async () => {
    if (!live) return view;
    try {
      const fresh = await orpc.integrations.listAgent({ vmId: initial.vm.id });
      setView(fresh);
      return fresh;
    } catch (error) {
      console.error("integrations.listAgent failed", error);
      return view;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, initial.vm.id]);

  const change = useConnectorChange({ live, initial: initial.pending, onSettled: () => refresh() });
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
  const authorizing = tracking?.status === "awaiting_authorization" ? tracking : null;
  const canAct = view.canManage && view.firewall.reachable && view.firewall.supported && !tracking;
  const mine = view.connections.filter((c) => c.assigned);
  const spare = view.connections.filter((c) => !c.assigned);

  return (
    <div className="grid grid-cols-1 gap-4" data-testid="agent-integrations-panel">
      <FirewallNotice firewall={view.firewall} />

      <div className="flex items-center gap-2">
        <div className="text-[13.5px] text-ink-2">
          {mine.length === 0 ? "This agent uses no apps yet." : `This agent may use ${mine.length} app${mine.length === 1 ? "" : "s"}.`}
        </div>
        <div className="ml-auto">
          <RefreshButton onRefresh={refresh} testId="agent-integrations-refresh" />
        </div>
      </div>

      {view.connections.length === 0 ? (
        <div className="rounded-xl border border-line bg-surface p-6 text-center" data-testid="agent-integrations-empty">
          <Plug className="mx-auto h-6 w-6 text-ink-2" />
          <div className="mt-2 text-sm font-semibold text-ink">No apps connected yet</div>
          <p className="mx-auto mt-1 max-w-md text-[13.5px] text-ink-2">
            Connect an app for your organization first, then come back to give this agent access.
          </p>
          <Link href="/dashboard/integrations" className="mt-3 inline-block text-[13px] font-medium underline">
            Go to Integrations
          </Link>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3">
          {[
            { title: "Apps this agent uses", list: mine, on: true },
            { title: "Also connected for the organization", list: spare, on: false },
          ]
            .filter((g) => g.list.length > 0)
            .map((g) => (
              <div key={g.title} className="grid grid-cols-1 gap-2">
                <div className="text-sm font-semibold text-ink">{g.title}</div>
                {g.list.map((c) => {
                  const s = statusLine(c);
                  return (
                    // Wraps on a phone: the status and the button move under the name instead of
                    // squeezing it to nothing.
                    <div key={c.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-line bg-surface p-3.5" data-testid={`agent-connector-${c.service}`}>
                      <KeyRound className="h-4 w-4 shrink-0 text-ink-2" />
                      <div className="min-w-0 flex-1 basis-[10rem]">
                        <div className="truncate text-[13.5px] font-semibold text-ink">
                          {c.serviceName}
                          {c.label ? <span className="font-normal text-ink-2"> · {c.label}</span> : null}
                        </div>
                        <div className="truncate text-[12.5px] text-ink-2">{c.accountLabel ?? c.authType.replace(/_/g, " ")}</div>
                      </div>
                      <StatusPill tone={s.tone} dot={false} className="text-[11.5px]">
                        {s.text}
                      </StatusPill>
                      <Button
                        size="sm"
                        variant={g.on ? "outline" : "default"}
                        disabled={!canAct || c.state !== "active"}
                        onClick={() =>
                          void change.start(
                            () => orpc.integrations.assign({ connectionId: c.id, vmId: view.vm.id, on: !g.on }),
                            g.on ? "Removing it from this agent…" : "Adding it to this agent…",
                            { connectionId: c.id, service: c.service, vmId: view.vm.id, kind: g.on ? "unassign" : "assign" },
                          )
                        }
                        data-testid={`agent-connector-toggle-${c.service}`}
                      >
                        {g.on ? "Remove access" : "Give access"}
                      </Button>
                    </div>
                  );
                })}
              </div>
            ))}
        </div>
      )}

      {tracking && !codeChange && !authorizing && <PendingNote note={state.note} />}
      {authorizing && <AuthorizeNote change={authorizing} onCancel={() => void change.cancel()} />}
      {state.error && !tracking ? (
        <div className="rounded-xl border border-block-border bg-block-soft px-4 py-3 text-[13.5px] text-block-fg" data-testid="agent-integrations-error">
          {state.error}
        </div>
      ) : null}

      <ChangeHistory recent={view.recent} />

      <ConfirmCodeDialog change={codeChange} state={state} sender="Your agent" onSubmit={change.confirm} onCancel={() => void change.cancel()} />
    </div>
  );
}
