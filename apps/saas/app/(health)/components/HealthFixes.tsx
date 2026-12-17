"use client";

import { useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { GrowStorageDialog } from "@/app/(agents)/components/GrowStorageDialog";
import type { HealthFix } from "../lib/health.schema";
import { openSupportChat } from "@/app/(support)/components/ChatwootWidget";

/** Where "Contact support" goes. One place, so it changes in one place. */
export const SUPPORT_HREF = "mailto:support@controlclaw.com?subject=Agent%20health%20check";

const LINKS: Partial<Record<HealthFix["kind"], { label: string; href: (vmId: string) => string }>> = {
  "firewall-page": { label: "Open Firewall", href: () => "/dashboard/firewall" },
  // The firewall is up but something on it is wrong: its own logs say what (docs/features/firewall-logs.md).
  "firewall-logs": { label: "Open firewall logs", href: () => "/dashboard/firewall/logs" },
  logs: { label: "Open logs", href: (vmId) => `/dashboard/agents/${vmId}/logs` },
  channels: { label: "Open Channels", href: (vmId) => `/dashboard/agents/${vmId}#channels` },
  model: { label: "Open Model", href: (vmId) => `/dashboard/agents/${vmId}#model` },
  // The Update button lives in the agent's Software section, with its confirmation code.
  update: { label: "Update", href: (vmId) => `/dashboard/agents/${vmId}#home` },
};

const ACTIONS: Partial<Record<HealthFix["kind"], { label: string; busy: string; done: string; run: (vmId: string) => Promise<unknown> }>> = {
  "start-agent": { label: "Start agent", busy: "Starting…", done: "Started.", run: (id) => orpc.vm.startVm({ id }) },
  "restart-agent": { label: "Restart agent", busy: "Restarting…", done: "Restarted.", run: (id) => orpc.vm.restartVm({ id }) },
  "turn-on-agent": { label: "Turn on agent", busy: "Turning on…", done: "Turning on. It takes a minute.", run: (id) => orpc.vm.resumeVm({ id }) },
  "restart-firewall": { label: "Restart firewall", busy: "Sending…", done: "The firewall will restart on its next check-in.", run: () => orpc.firewall.command({ action: "restart" }) },
};

/**
 * A tab on this same agent page: Next would push the URL without a `hashchange`, and the page's tabs
 * only follow that event. Setting the hash fires it.
 */
function followLink(e: React.MouseEvent, href: string, onLeave?: () => void) {
  onLeave?.();
  const [path, hash] = href.split("#");
  if (hash && path === window.location.pathname) {
    e.preventDefault();
    window.location.hash = hash;
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
}

/**
 * The fixes for one line or one step. Each is an action the console already has, with the rules it
 * already has: restarts go through the same RPCs as the agent and Firewall pages, Update opens the
 * Software section where its confirmation code is asked for, Doctor scrolls to Doctor.
 */
export function HealthFixes({
  vmId,
  fixes,
  canManage,
  onDone,
  onLeave,
  onAddStorage,
}: {
  vmId: string;
  fixes: HealthFix[];
  canManage: boolean;
  onDone?: () => void;
  onLeave?: () => void;
  /**
   * Opens "Add storage" somewhere that outlives this line. The health card passes it: its lines are
   * read again every 20 s, and a grow clears the line that offered it, so a dialog kept here would
   * vanish under its last screen (seen on a real agent). Without it the dialog is kept here, which
   * is right for the Check dialog, whose rows stay.
   */
  onAddStorage?: () => void;
}) {
  const [state, setState] = useState<{ kind: string; phase: "busy" | "done" | "error"; message?: string } | null>(null);
  const [storageOpen, setStorageOpen] = useState(false);
  // The check is run again when the dialog closes, not when the grow ends.
  const [storageGrown, setStorageGrown] = useState(false);
  if (fixes.length === 0) return null;
  const run = async (kind: HealthFix["kind"]) => {
    const a = ACTIONS[kind];
    if (!a) return;
    setState({ kind, phase: "busy" });
    try {
      await a.run(vmId);
      setState({ kind, phase: "done", message: a.done });
      onDone?.();
    } catch (err) {
      setState({ kind, phase: "error", message: err instanceof Error && err.message ? err.message : "That didn’t work. Try again." });
    }
  };
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2" data-testid="health-fixes">
      {fixes.map((f, i) => {
        if (f.kind === "link") {
          return (
            <Button key={`link-${i}`} size="sm" variant="outline-surface" asChild data-testid="health-fix-link">
              <Link href={f.href} onClick={(e) => followLink(e, f.href, onLeave)}>
                {f.label}
              </Link>
            </Button>
          );
        }
        const action = ACTIONS[f.kind];
        if (action) {
          if (!canManage) return null;
          const busy = state?.kind === f.kind && state.phase === "busy";
          return (
            <Button key={f.kind} size="sm" variant="outline-surface" disabled={busy || state?.phase === "busy"} onClick={() => void run(f.kind)} data-testid={`health-fix-${f.kind}`}>
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              {busy ? action.busy : action.label}
            </Button>
          );
        }
        const link = LINKS[f.kind];
        if (link) {
          if (f.kind === "update" && !canManage) return null;
          const href = link.href(vmId);
          return (
            <Button key={f.kind} size="sm" variant="outline-surface" asChild data-testid={`health-fix-${f.kind}`}>
              <Link href={href} onClick={(e) => followLink(e, href, onLeave)}>
                {link.label}
              </Link>
            </Button>
          );
        }
        // Opens "Add storage" here, over whatever is open, so the check can be run again after it.
        if (f.kind === "add-storage") {
          if (!canManage) return null;
          return (
            <span key={f.kind}>
              <Button size="sm" variant="outline-surface" onClick={() => (onAddStorage ? onAddStorage() : setStorageOpen(true))} data-testid="health-fix-add-storage">
                Add storage
              </Button>
              {onAddStorage ? null : (
                <GrowStorageDialog
                  vmId={vmId}
                  open={storageOpen}
                  onGrown={() => setStorageGrown(true)}
                  onOpenChange={(open) => {
                    setStorageOpen(open);
                    if (!open && storageGrown) {
                      setStorageGrown(false);
                      onDone?.();
                    }
                  }}
                />
              )}
            </span>
          );
        }
        if (f.kind === "doctor")
          return (
            <Button
              key={f.kind}
              size="sm"
              variant="outline-surface"
              data-testid="health-fix-doctor"
              onClick={() => {
                onLeave?.();
                document.getElementById("doctor")?.scrollIntoView({ behavior: "smooth", block: "start" });
              }}
            >
              Open Doctor
            </Button>
          );
        if (f.kind === "kill-switch")
          return (
            <span key={f.kind} className="text-[12.5px] text-ink-2" data-testid="health-fix-kill-switch">
              Release it with <b className="font-semibold text-ink">Emergency stop</b> at the top of the page.
            </span>
          );
        return (
          <Button key={f.kind} size="sm" variant="link" asChild className="h-8 px-1" data-testid="health-fix-support">
            <a
              href={SUPPORT_HREF}
              onClick={(e) => {
                // The support chat (Chatwoot), when the person allowed it to load, with what it is
                // about; otherwise the email link, with its subject.
                if (openSupportChat("My agent’s health check found a problem.")) e.preventDefault();
              }}
            >
              Contact support
            </a>
          </Button>
        );
      })}
      {state && state.phase !== "busy" ? (
        <span className={state.phase === "error" ? "text-[12.5px] text-block-fg" : "text-[12.5px] text-allow-fg"} data-testid="health-fix-result">
          {state.message}
        </span>
      ) : null}
    </div>
  );
}
