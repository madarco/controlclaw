"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Bot, ChevronDown, Loader2, Search } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { Badge, selectClass } from "@/app/(dashboard)/components/console-ui";
import type { UsageKeyKind, UsageMonth } from "../lib/ai-usage.schema";
import { fmtTokens, fmtUsd, monthHref, monthLabel, type EntityUsage } from "../lib/usage-calc";

/** Shared pieces of the AI usage pages (docs/features/ai-usage.md). */

const KIND: Record<UsageKeyKind, { label: string; tone: "brand" | "allow" | "neutral" }> = {
  sub: { label: "Subscription", tone: "brand" },
  incl: { label: "Included", tone: "allow" },
  api: { label: "Pay per use", tone: "neutral" },
  other: { label: "Other provider", tone: "neutral" },
};

/** Picks the month the page shows: this one, or an earlier one with usage. */
export function MonthPicker({ month, path }: { month: UsageMonth; path: string }) {
  const router = useRouter();
  const current = month.options[0];
  return (
    <select
      aria-label="Month"
      className={cn(selectClass, "w-auto min-w-[150px]")}
      value={month.key}
      onChange={(e) => router.push(monthHref(path, e.target.value === current ? null : e.target.value))}
      data-testid="ai-usage-month"
    >
      {month.options.map((m) => (
        <option key={m} value={m}>
          {m === current ? "This month" : monthLabel(m)}
        </option>
      ))}
    </select>
  );
}

export function KindBadge({ kind }: { kind: UsageKeyKind }) {
  return <Badge tone={KIND[kind].tone}>{KIND[kind].label}</Badge>;
}

/** What an agent was doing, and what a firewall checked. */
export const ACTIVITY_LABEL: Record<string, string> = {
  chat: "Chat conversations",
  scheduled: "Scheduled tasks",
  heartbeat: "Heartbeats",
  email: "Email",
  meeting: "Meetings",
  call: "Phone calls",
  other: "Sub-agents and other",
};

export const CHECK_LABEL: Record<string, string> = {
  requests: "AI review of requests",
  review: "AI log review",
  log_review_agent: "AI log review investigations",
  messages: "Message scan",
  email: "Email inspection",
  meetings: "Meeting safeguards",
  websites: "Website and webhook checks",
  apps: "App and MCP checks",
  other: "Other checks",
};

/** A bar and a percentage, for a row's share of the total. */
export function Share({ v }: { v: number }) {
  const pct = Number.isFinite(v) ? v : 0;
  return (
    <div className="flex items-center gap-2 text-[12px] text-ink-2 tabular-nums">
      <div className="h-[6px] w-16 overflow-hidden rounded-full bg-bg-2">
        <div className="h-full rounded-full bg-brand" style={{ width: `${Math.max(2, Math.min(100, pct * 100))}%` }} />
      </div>
      <span>{Math.round(pct * 100)}%</span>
    </div>
  );
}

/** Billed: dollars on a key paid per use; "In plan" or "Included" otherwise. */
export function Billed({ kind, v }: { kind: UsageKeyKind; v: number }) {
  return kind === "api" ? <>{fmtUsd(v)}</> : <span className="text-ink-2">{kind === "sub" ? "In plan" : kind === "incl" ? "Included" : "Not known"}</span>;
}

/** At API prices, marked as an estimate where nothing is billed per token, and as a floor without a price. */
export function AtApi({ v, kind, unpriced }: { v: number; kind?: UsageKeyKind; unpriced?: boolean }) {
  if (unpriced && v === 0) return <span className="text-ink-2">no price</span>;
  return (
    <>
      {unpriced ? "≥ " : ""}
      {fmtUsd(v)}
      {kind && kind !== "api" ? <span className="ml-[5px] text-[11px] text-ink-2">est.</span> : null}
    </>
  );
}

/** Goes to Stripe Checkout for a top-up. The webhook credits it once paid. */
export async function goToTopup(amountUsd: number): Promise<void> {
  const { url } = await orpc.aiUsage.buyTopup({ amountUsd });
  window.location.href = url;
}

/** **Top up**: the amounts in a menu. $10 buys $10 of usage at the providers' prices. */
export function TopupButton({ amounts, suggested, size = "sm" }: { amounts: number[]; suggested?: number | null; size?: "sm" | "default" }) {
  const [busy, setBusy] = useState(false);
  const buy = async (usd: number) => {
    setBusy(true);
    try {
      await goToTopup(usd);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Couldn’t open checkout. Try again.");
      setBusy(false);
    }
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size={size} disabled={busy} data-testid="ai-usage-topup">
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
          Top up AI credit
          <ChevronDown className="h-3.5 w-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[270px]">
        <DropdownMenuLabel className="text-[12px] font-normal text-ink-2">
          $10 buys $10 of usage at the providers’ prices, no markup. Used after your plan’s tokens; what is left carries over.
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {amounts.map((usd) => (
          <DropdownMenuItem key={usd} className="cursor-pointer justify-between" onSelect={() => void buy(usd)} data-testid={`ai-usage-topup-${usd}`}>
            <span>${usd}</span>
            {suggested === usd ? <span className="text-[11.5px] text-brand-ink">Covers the forecast</span> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The agent picker: search, select all (or the results), clear, "Only", and whether the firewall
 * counts. The list scrolls, so it holds any number of agents.
 */
export function AgentPicker({
  agents,
  selected,
  onSelected,
  firewall,
  fwOn,
  onFwOn,
}: {
  agents: EntityUsage[];
  selected: ReadonlySet<string>;
  onSelected: (s: Set<string>) => void;
  firewall: EntityUsage | null;
  fwOn: boolean;
  onFwOn: (on: boolean) => void;
}) {
  const [q, setQ] = useState("");
  const n = selected.size;
  const label =
    n === 0 ? "No agents" : n === 1 ? (agents.find((a) => selected.has(a.entity.id))?.entity.name ?? "1 agent") : n === agents.length ? `All ${n} agents` : `${n} of ${agents.length} agents`;
  const shown = useMemo(() => agents.filter((a) => a.entity.name.toLowerCase().includes(q.trim().toLowerCase())), [agents, q]);
  const toggle = (id: string) => {
    const s = new Set(selected);
    if (s.has(id)) s.delete(id);
    else s.add(id);
    onSelected(s);
  };
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" data-testid="ai-usage-picker">
          <Bot className="h-3.5 w-3.5" />
          <span className="max-w-[180px] truncate">{label}</span>
          <ChevronDown className="h-3.5 w-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[min(320px,calc(100vw-32px))] overflow-hidden p-0">
        <div className="flex items-center gap-2 border-b border-line px-3 py-2.5 text-ink-2">
          <Search className="h-3.5 w-3.5 shrink-0" />
          <input
            aria-label="Search agents"
            placeholder={`Search ${agents.length} agents`}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="min-w-0 flex-1 bg-transparent text-[13.5px] text-ink outline-none"
          />
        </div>
        <div className="flex items-center gap-3 border-b border-line px-3 py-2 text-[12px] text-ink-2">
          <span>{n} selected</span>
          <span className="flex-1" />
          <button type="button" className="font-medium text-brand hover:underline" onClick={() => onSelected(new Set([...selected, ...shown.map((a) => a.entity.id)]))}>
            {q.trim() ? "Select results" : "Select all"}
          </button>
          <button type="button" className="font-medium text-brand hover:underline" onClick={() => onSelected(new Set())}>
            Clear
          </button>
        </div>
        <div className="max-h-[296px] overflow-y-auto p-1">
          {shown.map((a) => (
            <label key={a.entity.id} className="group flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-[7px] text-[13px] hover:bg-bg-2">
              <input type="checkbox" className="h-[15px] w-[15px] shrink-0 accent-[var(--brand)]" checked={selected.has(a.entity.id)} onChange={() => toggle(a.entity.id)} />
              <span className={cn("min-w-0 flex-1 truncate", a.entity.deleted && "text-ink-2")}>{a.entity.name}</span>
              <button
                type="button"
                className="text-[12px] font-medium text-brand opacity-0 group-hover:opacity-100 focus:opacity-100"
                onClick={(e) => {
                  e.preventDefault();
                  onSelected(new Set([a.entity.id]));
                }}
              >
                Only
              </button>
              <span className="min-w-[44px] text-right text-[12px] text-ink-2 tabular-nums">{fmtTokens(a.tok)}</span>
            </label>
          ))}
          {shown.length === 0 ? <div className="px-3 py-3.5 text-center text-[12.5px] text-ink-2">No agent matches “{q}”</div> : null}
        </div>
        {firewall ? (
          <label className="flex cursor-pointer items-center gap-2.5 border-t border-line px-3 py-2.5 text-[13px] hover:bg-bg-2">
            <input type="checkbox" className="h-[15px] w-[15px] shrink-0 accent-[var(--brand)]" checked={fwOn} onChange={() => onFwOn(!fwOn)} data-testid="ai-usage-picker-firewall" />
            <span className="flex-1">Include firewall usage</span>
            <span className="min-w-[44px] text-right text-[12px] text-ink-2 tabular-nums">{fmtTokens(firewall.tok)}</span>
          </label>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
