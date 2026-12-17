"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Bot, ExternalLink, Monitor, Sliders } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { useSupportAddress } from "@/lib/support-context";
import { cn } from "@/lib/utils";
import { ActionMenu, Dot } from "@/app/(dashboard)/components/console-ui";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";
import { agentLiveStatus, type AgentLive, type AgentLastAction } from "../lib/agent-live";
import { openClawCanOpen } from "../lib/openclaw-state";
import { setupLine, type OpenClawState } from "./AgentCard";
import type { AgentLiveCardVm } from "./AgentLiveCard";

/**
 * The Agents list as a table (the design's `V3AgentsList`): agent, status with its approvals, the
 * last thing it did, and a menu. No spend column (owner decision 8). The whole row opens the agent;
 * the name is the link a keyboard reaches.
 */
export function AgentsTable({
  vms,
  live,
  openClaw = {},
  unreachable = [],
  demo = false,
}: {
  vms: readonly AgentLiveCardVm[];
  live: Record<string, AgentLive | undefined>;
  openClaw?: Record<string, OpenClawState | undefined>;
  unreachable?: readonly string[];
  demo?: boolean;
}) {
  const support = useSupportAddress();
  const router = useRouter();
  const go = (id: string) => !demo && router.push(`/dashboard/agents/${id}`);
  return (
    <div className="overflow-x-auto rounded-[14px] border border-line bg-surface" data-testid="agents-table">
      <table className="w-full border-separate border-spacing-0 text-[14px]">
        <thead>
          <tr className="bg-bg-2 text-left text-[13px] font-medium text-ink-2">
            <th className="border-b border-line px-3 py-3 font-medium sm:px-[18px]">Agent</th>
            <th className="border-b border-line px-3 py-3 font-medium sm:px-[18px]">Status</th>
            <th className="hidden border-b border-line px-[18px] py-3 font-medium md:table-cell">Last action</th>
            <th className="w-[1%] border-b border-line py-3 pr-3 sm:pr-[18px]" aria-label="Actions" />
          </tr>
        </thead>
        <tbody>
          {vms.map((vm) => {
            const setup = setupLine(vm);
            const status = agentLiveStatus({
              status: vm.status,
              killSwitch: vm.killSwitch,
              stopReason: vm.stopReason,
              support,
              unreachable: unreachable.includes(vm.id),
              openClaw: openClaw[vm.id],
              setupFailed: setup?.tone === "block",
              doing: live[vm.id] ? (live[vm.id]!.doing ?? null) : undefined,
            });
            const running = vm.status === "running" && vm.killSwitch !== "stopped";
            const pending = vm.pendingRequests ?? 0;
            const last = live[vm.id]?.lastAction ?? null;
            const name = vm.displayName || vm.name;
            return (
              <tr
                key={vm.id}
                onClick={() => go(vm.id)}
                data-testid="agents-table-row"
                className={cn("cursor-pointer transition-colors hover:bg-bg-2/60 [&:not(:first-child)>td]:border-t [&>td]:border-line", !running && "[&>td:not(:last-child)]:opacity-60")}
              >
                <td className="px-3 py-3.5 align-middle sm:px-[18px]">
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="hidden h-[34px] w-[34px] shrink-0 place-items-center rounded-[9px] bg-brand-soft text-brand sm:grid">
                      <Bot className="h-4 w-4" />
                    </span>
                    <div className="min-w-0">
                      <Link
                        href={`/dashboard/agents/${vm.id}`}
                        onClick={(e) => e.stopPropagation()}
                        className="block max-w-[140px] truncate text-[15px] font-semibold text-ink hover:underline sm:max-w-[260px]"
                      >
                        {name}
                      </Link>
                      {/* Below md the last action has no column; it sits under the name. */}
                      <div className="max-w-[140px] truncate text-[12px] text-ink-2 sm:max-w-[260px] md:hidden">
                        {setup ? setup.text : last ? <LastAction action={last} /> : null}
                      </div>
                    </div>
                  </div>
                </td>
                <td className="px-3 py-3.5 align-middle sm:px-[18px]">
                  <div className="flex flex-col items-start gap-1.5">
                    <Dot tone={status.tone} className="sm:whitespace-nowrap">
                      {status.label}
                    </Dot>
                    {pending > 0 ? (
                      <Link
                        href="/dashboard/requests"
                        onClick={(e) => e.stopPropagation()}
                        data-testid="agents-table-approvals"
                        className="inline-flex h-6 items-center rounded-full border border-ask-border bg-ask-soft px-2.5 text-[12.5px] font-semibold whitespace-nowrap text-ask-fg hover:bg-ask-soft/80"
                      >
                        {pending} {pending === 1 ? "approval" : "approvals"}
                      </Link>
                    ) : null}
                  </div>
                </td>
                <td className="hidden max-w-[42ch] px-[18px] py-3.5 align-middle leading-[1.55] text-ink-2 md:table-cell">
                  {setup ? setup.text : last ? <LastAction action={last} /> : <span className="text-ink-2/70">Nothing yet</span>}
                </td>
                <td className="py-3.5 pr-3 align-middle sm:pr-[18px]" onClick={(e) => e.stopPropagation()}>
                  <ActionMenu
                    items={[
                      { icon: Sliders, label: "Open settings", onClick: () => go(vm.id) },
                      {
                        icon: ExternalLink,
                        label: "Open chat",
                        disabled: !running || !!vm.openPending || (openClaw[vm.id] !== undefined && !openClawCanOpen(openClaw[vm.id]!)),
                        onClick: () => !demo && void openInNewTab(() => orpc.vm.openAgent({ id: vm.id }), "Couldn’t open the agent’s chat. Try again."),
                      },
                      {
                        icon: Monitor,
                        label: "Watch screen",
                        disabled: !running,
                        onClick: () => !demo && void openInNewTab(() => orpc.vm.openAgentBrowser({ id: vm.id }), "Couldn’t open the agent’s screen"),
                      },
                    ]}
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** "browser · `skyscanner.net` · 4m ago". */
function LastAction({ action }: { action: AgentLastAction }) {
  const verdict = action.status === "blocked" ? "blocked" : action.status === "asked" ? "asked" : action.status === "failed" ? "failed" : null;
  return (
    <span data-testid="agents-table-last-action">
      {action.what}
      {action.host ? (
        <>
          {" · "}
          <code className="rounded-[5px] bg-bg-2 px-1.5 py-0.5 font-mono text-[12px] text-ink-2">{action.host}</code>
        </>
      ) : null}
      {verdict ? <span className={cn(" font-medium", verdict === "asked" ? "text-ask-fg" : "text-block-fg")}> · {verdict}</span> : null}
      {" · "}
      <RelativeTime date={action.at} />
    </span>
  );
}
