"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, LogOut, MonitorSmartphone, Trash2 } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState, Sec, StatusLine } from "@/app/(dashboard)/components/console-ui";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import type { BrowserRow, BrowsersView } from "../lib/browsers.schema";

/**
 * Devices → Browsers (docs/plans/browser-enrollment.md, PR 3). The browsers the organization's
 * firewall will sign in to its agents, as the firewall last reported them, with Remove and Sign
 * out all. Neither needs a code: both only take access away.
 *
 * `live={false}` is what the demo page passes: nothing is called and nothing polls.
 */

const POLL_MS = 5_000;

const VIA: Record<BrowserRow["via"], string> = {
  code: "Confirmed with a code",
  tofu: "Added before anyone could receive codes",
};

function statusLine(view: BrowsersView): { tone: "ok" | "warn" | "err" | "neutral"; text: React.ReactNode } | null {
  if (view.state === "no-firewall") return null;
  if (view.state === "not-supported") return { tone: "err", text: "Update your firewall. Every Open goes through it, so your agents can’t be opened until then." };
  if (!view.firewallAnswering) return { tone: "err", text: "Your firewall isn’t answering, so new sign-ins are paused. Browsers already signed in keep working." };
  if (view.freeWindow) return { tone: "warn", text: "No one can receive codes yet, so new browsers get in without one. Approve someone on a channel to start requiring codes." };
  return { tone: "ok", text: "A new browser needs a code from your chat channel before it can open your agents." };
}

function BrowserItem({ b, canManage, busy, onRemove }: { b: BrowserRow; canManage: boolean; busy: boolean; onRemove: (b: BrowserRow) => void }) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-line bg-surface px-[14px] py-[10px]" data-testid={`browser-${b.deviceId}`}>
      <div className="min-w-[12rem] flex-1">
        <div className="flex flex-wrap items-center gap-x-2 text-[13.5px] font-semibold text-ink">
          <span className="truncate">{b.label}</span>
          {b.isYou ? <span className="rounded-full bg-brand-soft px-2 py-[1px] text-[11.5px] font-medium text-brand-ink">You</span> : null}
        </div>
        <p className="text-[12.5px] text-ink-2">
          <span className="break-all">{b.memberName ?? "A former member"}</span>
          {b.email ? <span className="break-all">{` · ${b.email}`}</span> : null}
        </p>
        <p className={cn("text-[12.5px]", b.via === "code" ? "text-ink-2" : "text-ask-fg")}>
          {VIA[b.via]} · first <RelativeTime date={b.createdAt} /> · last <RelativeTime date={b.lastUsedAt} />
        </p>
      </div>
      {canManage ? (
        b.removing ? (
          <span className="inline-flex items-center gap-1.5 text-[12.5px] text-ink-2">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            Removing…
          </span>
        ) : (
          <Button variant="outline" size="sm" onClick={() => onRemove(b)} disabled={busy} data-testid={`browser-remove-${b.deviceId}`}>
            <Trash2 className="h-[14px] w-[14px]" />
            Remove
          </Button>
        )
      ) : null}
    </li>
  );
}

export function BrowsersPanel({ initial, live = true, className }: { initial: BrowsersView; live?: boolean; className?: string }) {
  const [view, setView] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<BrowserRow | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  const refresh = useCallback(async () => {
    if (!live) return;
    try {
      setView(await orpc.browsers.list());
    } catch {
      /* keep what is on screen; the next poll tries again */
    }
  }, [live]);

  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [live, refresh]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      if (live) await fn();
      await refresh();
      setRemoving(null);
      setSigningOut(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const status = statusLine(view);

  return (
    <Sec
      id="browsers"
      title="Browsers"
      sub="The browsers your firewall signs in to your agents. Removing one signs it out of every agent, and it then needs a code to open one again."
      className={className}
      data-testid="browsers-panel"
    >
      <div className="flex flex-col gap-3">
        {status ? (
          <StatusLine tone={status.tone} data-testid="browsers-status">
            {status.text}
          </StatusLine>
        ) : null}

        {view.state === "ok" && view.agentsWithoutChecks.length > 0 ? (
          <StatusLine tone="warn" data-testid="browsers-agents-without-checks">
            Update {view.agentsWithoutChecks.length === 1 ? "this agent" : "these agents"} to open {view.agentsWithoutChecks.length === 1 ? "it" : "them"}:{" "}
            <b className="break-all">{view.agentsWithoutChecks.join(", ")}</b>
          </StatusLine>
        ) : null}

        {error ? (
          <div className="rounded-xl border border-block-border bg-block-soft px-3 py-2 text-[13px] text-block-fg" data-testid="browsers-error">
            {error}
          </div>
        ) : null}

        {view.state === "no-firewall" ? (
          <EmptyState icon={MonitorSmartphone} title="No firewall" data-testid="browsers-empty">
            Browser checks need a secured agent and its firewall.
          </EmptyState>
        ) : view.state === "ok" && view.browsers.length === 0 ? (
          <EmptyState icon={MonitorSmartphone} title="No browsers yet" data-testid="browsers-empty">
            A browser appears here the first time someone opens an agent with it.
          </EmptyState>
        ) : view.state === "ok" ? (
          <ul className="flex flex-col gap-2" data-testid="browsers-list">
            {view.browsers.map((b) => (
              <BrowserItem key={b.deviceId} b={b} canManage={view.canManage} busy={busy} onRemove={setRemoving} />
            ))}
          </ul>
        ) : null}

        {view.state === "ok" && view.total > view.browsers.length ? (
          <p className="text-[12.5px] text-ink-2">
            Showing the {view.browsers.length} most recently used of {view.total}.
          </p>
        ) : null}

        {view.state === "ok" && view.canManage && view.total > 0 ? (
          <div>
            <Button variant="outline" onClick={() => setSigningOut(true)} disabled={busy || view.signingOutAll} data-testid="browsers-sign-out-all">
              <LogOut className="h-[15px] w-[15px]" />
              Sign out all browsers
            </Button>
          </div>
        ) : null}
      </div>

      <Dialog open={!!removing} onOpenChange={(o) => !o && !busy && setRemoving(null)}>
        <DialogContent className="sm:max-w-[480px]" data-testid="browsers-remove-dialog">
          <DialogHeader>
            <DialogTitle>Remove this browser?</DialogTitle>
            <DialogDescription>
              {removing ? `${removing.label}, ${removing.memberName ?? "a former member"}.` : ""} It’s signed out of every agent and needs a code to open one again.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRemoving(null)} disabled={busy}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={() => removing && void act(() => orpc.browsers.revoke({ deviceId: removing.deviceId }))} disabled={busy} data-testid="browsers-remove-confirm">
              {busy ? <Loader2 className="h-[15px] w-[15px] animate-spin" /> : <Trash2 className="h-[15px] w-[15px]" />}
              Remove browser
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={signingOut} onOpenChange={(o) => !o && !busy && setSigningOut(false)}>
        <DialogContent className="sm:max-w-[480px]" data-testid="browsers-sign-out-dialog">
          <DialogHeader>
            <DialogTitle>Sign out every browser?</DialogTitle>
            <DialogDescription>
              Everyone, you included, is signed out of every agent. Each browser needs a code from your chat channel to open an agent again.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSigningOut(false)} disabled={busy}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={() => void act(() => orpc.browsers.signOutAll())} disabled={busy} data-testid="browsers-sign-out-confirm">
              {busy ? <Loader2 className="h-[15px] w-[15px] animate-spin" /> : <LogOut className="h-[15px] w-[15px]" />}
              Sign out all browsers
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Sec>
  );
}
