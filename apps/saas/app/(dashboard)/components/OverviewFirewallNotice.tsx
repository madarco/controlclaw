import Link from "next/link";
import { ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";

/** The page state, plus `stopped`: the firewall's server is off (docs/features/stop-reasons.md). */
export type FirewallNoticeState = "active" | "starting" | "inactive" | "none" | "stopped";

const NOTICE: Record<FirewallNoticeState, { title: string; text: string; tone: "brand" | "ask" | "muted" }> = {
  active: {
    title: "Firewall is on.",
    text: "It checks everything your agents send to the internet against your rules, and logs it.",
    tone: "brand",
  },
  stopped: {
    title: "Firewall is stopped.",
    text: "Your agents can’t reach the internet until it runs again. The Firewall page says why.",
    tone: "ask",
  },
  starting: {
    title: "Firewall is starting.",
    text: "It checks nothing until it is running.",
    tone: "muted",
  },
  inactive: {
    title: "Firewall is off.",
    text: "Your agents reach the internet directly, so nothing they send is checked or logged. New agents get the firewall automatically.",
    tone: "ask",
  },
  none: {
    title: "The firewall comes with your first agent.",
    text: "Create one, and the firewall checks everything it sends out against your rules and logs it.",
    tone: "muted",
  },
};

/**
 * The Overview's word on the firewall, under the rail, in whichever state it is in. For a new
 * organization it is the only place that says an agent brings a firewall with it.
 */
export function OverviewFirewallNotice({ state, canManage }: { state: FirewallNoticeState; canManage: boolean }) {
  const n = NOTICE[state];
  return (
    <div
      className={cn(
        "flex gap-3 rounded-[14px] border p-3.5 text-[13px] text-ink-2",
        n.tone === "brand" ? "border-brand-border bg-brand-soft" : n.tone === "ask" ? "border-ask-border bg-ask-soft" : "border-line bg-bg-2",
      )}
      data-testid={`firewall-notice-${state}`}
    >
      <ShieldCheck className={cn("mt-0.5 h-4 w-4 shrink-0", n.tone === "brand" ? "text-brand-soft-fg" : n.tone === "ask" ? "text-ask-fg" : "text-ink-2")} />
      <div className="min-w-0 flex-1">
        <strong className="text-ink">{n.title}</strong> {n.text}
        {state !== "none" && canManage ? (
          <Link href="/dashboard/firewall" className="mt-1.5 block text-[12.5px] font-semibold text-brand hover:underline" data-testid="firewall-notice-manage">
            Manage firewall →
          </Link>
        ) : null}
      </div>
    </div>
  );
}
