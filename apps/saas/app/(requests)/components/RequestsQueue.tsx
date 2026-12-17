"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, Info } from "lucide-react";
import { toast } from "sonner";
import { orpc } from "@/lib/orpc.client";
import { useSession } from "@/lib/auth.client";
import { hasPermission } from "@/lib/permissions";
import { PermissionCard } from "./PermissionCard";
import type { PermissionRequestListItem } from "../lib/requests.schema";
import { isAgentAsk } from "@/app/(mcp)/lib/agent-asks";
import { isSkillAsk } from "@/app/(mcp)/lib/skill-asks";
import { isCatalogAsk } from "@/app/(mcp)/lib/catalog-asks";
import { AGENT_PAGE_AREAS, CODE_PAGES } from "@/app/(mcp)/components/CatalogAskCard";

interface RequestsQueueProps {
  initial: PermissionRequestListItem[];
  /** Subscribe to /api/stream for live changes. Off on the demo page. */
  live?: boolean;
  /** Force the "Always allow" button on or off (the demo); otherwise follows the member role. */
  canAlwaysAllow?: boolean;
  /** The firewall keeps the Auto approve rules: "Always allow" asks for its code on the card. */
  autoOnFirewall?: boolean;
}

export function RequestsQueue({ initial, live = true, canAlwaysAllow, autoOnFirewall }: RequestsQueueProps) {
  const [items, setItems] = useState(initial);
  const { data: session } = useSession();
  // Optimistic while the session is still loading, so owners and admins never see the buttons
  // flash in. The procedure is the real gate either way.
  const canResolve = session?.memberRole ? hasPermission(session.memberRole, "resolvePermissionRequest") : true;
  const alwaysAllow =
    canAlwaysAllow ??
    (session?.memberRole
      ? canResolve && hasPermission(session.memberRole, "manageSecurityRules")
      : false);

  const refresh = useCallback(async () => {
    try {
      const fresh = await orpc.requests.listPermissionRequests({ status: "pending" });
      setItems(fresh);
    } catch (err) {
      console.error("Failed to refresh permission requests", err);
    }
  }, []);

  useEffect(() => {
    if (!live || typeof window === "undefined" || typeof EventSource === "undefined") return;

    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void refresh();
      }, 150);
    };

    const es = new EventSource("/api/stream");
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "resolved") {
          setItems((prev) => prev.filter((r) => r.id !== msg.id));
        } else if (msg.type === "created") {
          scheduleRefresh();
        }
      } catch {
        // ignore malformed messages
      }
    };
    es.onerror = () => {
      // EventSource auto-reconnects; nothing to do here.
    };
    return () => {
      es.close();
      if (refreshTimer) clearTimeout(refreshTimer);
    };
  }, [live, refresh]);

  const handleAlwaysAllow = useCallback(async (id: string) => {
    let removed: PermissionRequestListItem | undefined;
    setItems((prev) => {
      removed = prev.find((r) => r.id === id);
      return prev.filter((r) => r.id !== id);
    });
    try {
      await orpc.requests.approveAlways({ id });
      toast.success("Approved. A new rule now allows this for the agent. Edit it in Security rules.");
    } catch (err) {
      console.error("approveAlways failed", err);
      toast.error("Couldn’t save your answer. Try again.");
      if (removed) {
        setItems((prev) => (prev.some((p) => p.id === id) ? prev : [removed!, ...prev]));
      }
    }
  }, []);

  const handleResolve = useCallback(
    async (id: string, decision: "approved" | "denied", opts?: { alwaysAllow?: boolean }) => {
      let removed: PermissionRequestListItem | undefined;
      setItems((prev) => {
        removed = prev.find((r) => r.id === id);
        return prev.filter((r) => r.id !== id);
      });
      try {
        const done = await orpc.requests.resolvePermissionRequest({ id, decision, ...(decision === "approved" ? { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone } : {}), ...(opts?.alwaysAllow ? { alwaysAllow: true } : {}) });
        const ask = decision === "approved" && isAgentAsk(done.proposal) ? done.proposal : null;
        const skillAsk = decision === "approved" && isSkillAsk(done.proposal) ? done.proposal : null;
        const catalogAsk = decision === "approved" && isCatalogAsk(done.proposal) ? done.proposal : null;
        if (skillAsk && done.status === "failed") toast.error(`Approved, but it failed. ${done.applyError ?? ""}`.trim());
        else if (skillAsk?.family === "skill_install") {
          // The code is the person's next step, on the skill's or set's own page.
          const href = `/dashboard/${skillAsk.item.kind === "notes" ? "notes" : "skills"}/${skillAsk.item.id}`;
          toast.success(`Approved. The agents are getting ready. If your firewall sends you a confirmation code, type it on the ${skillAsk.item.kind === "notes" ? "set’s" : "skill’s"} page.`, { action: { label: "Open it", onClick: () => window.location.assign(href) } });
        } else if (skillAsk) {
          const left = (skillAsk.result?.removed ?? []).filter((r) => r.result !== "removed").length;
          toast.success(left ? `Approved. Removed, except on ${left} ${left === 1 ? "agent" : "agents"}: see the ${skillAsk.item.kind === "notes" ? "set’s" : "skill’s"} page.` : "Approved and removed.");
        } else if (ask && done.status === "failed") toast.error(`Approved, but it failed. ${done.applyError ?? ""}`.trim());
        else if (ask?.family === "template_apply") {
          const href = `/dashboard/agents/${ask.target.id}`;
          toast.success(`Asked ${ask.target.name} what the template would change. Apply it on the agent's page.`, { action: { label: "Open the agent", onClick: () => window.location.assign(href) } });
        } else if (ask) toast.success(ask.family === "agent_create" ? "Approved. Creating the agent…" : "Approved. Creating the agents one at a time…");
        else if (catalogAsk && done.status === "failed") toast.error(`Approved, but it failed. ${done.applyError ?? ""}`.trim());
        else if (catalogAsk?.result?.changeId) {
          // The firewall may ask for a code; the page where this is set picks the waiting change up.
          // An update is confirmed on that agent's own page.
          const page = catalogAsk.codeArea && AGENT_PAGE_AREAS.includes(catalogAsk.codeArea) ? { href: `/dashboard/agents/${catalogAsk.target.id}`, name: `${catalogAsk.target.name}'s` } : catalogAsk.codeArea ? CODE_PAGES[catalogAsk.codeArea] : undefined;
          toast.success(`Approved. If your firewall sends you a confirmation code, type it on the ${page?.name ?? "console"} page.`, page ? { action: { label: "Open it", onClick: () => window.location.assign(page.href) } } : undefined);
        } else if (catalogAsk) toast.success("Approved and done.");
        else if (opts?.alwaysAllow) toast.success("Approved. This recipient is now always allowed. Remove them under Email in Security rules.");
        else
          toast.success(
            decision === "approved"
              ? "Approved. The agent continues."
              : "Denied. The action was cancelled.",
          );
      } catch (err) {
        console.error("resolvePermissionRequest failed", err);
        // A reason to wait (another batch is running) is said as it is; the card comes back.
        const message = err instanceof Error && (err as { code?: string }).code === "CONFLICT" && err.message ? err.message : "Couldn’t save your answer. Try again.";
        toast.error(message);
        if (removed) {
          setItems((prev) => (prev.some((p) => p.id === id) ? prev : [removed!, ...prev]));
        }
      }
    },
    [],
  );

  return (
    <>
      <div className="mb-5 flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <h1 className="text-[24px] font-semibold tracking-[-0.015em] text-ink">Permission requests</h1>
          <p className="mt-1 max-w-[640px] text-[13.5px] text-ink-2">
            Risky actions paused by your security rules. Approve to let the agent continue, or deny to
            cancel.
          </p>
        </div>
        <span className="mt-1 inline-flex h-[30px] shrink-0 items-center gap-2 rounded-full border border-ask-border bg-ask-soft px-3 text-[12.5px] font-semibold text-ask-fg">
          <span className="h-[6px] w-[6px] rounded-full bg-ask" />
          {items.length} pending
        </span>
      </div>

      {items.length === 0 ? (
        <div className="rounded-[14px] border border-line bg-surface p-10 text-center">
          <div className="mx-auto grid h-11 w-11 place-items-center rounded-full bg-allow-soft text-allow-fg">
            <CheckCircle2 className="h-[22px] w-[22px]" />
          </div>
          <div className="mt-3 text-[15px] font-semibold text-ink">You’re all caught up</div>
          <div className="mt-1 text-[13px] text-ink-2">
            No actions are waiting for your approval. New requests appear here.
          </div>
        </div>
      ) : (
        <div>
          {items.map((r) => (
            <PermissionCard
              key={r.id}
              request={r}
              onResolve={handleResolve}
              canResolve={canResolve}
              onAlwaysAllow={alwaysAllow ? handleAlwaysAllow : undefined}
              autoOnFirewall={autoOnFirewall}
            />
          ))}
        </div>
      )}

      <div className="mt-5 flex gap-3 rounded-[12px] border border-line bg-bg-2 px-4 py-3 text-[13px] text-ink-2">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-ink-2" />
        <div>
          Requests appear here whenever an agent matches a rule set to <strong className="text-ink">ask</strong>,
          and whenever OpenClaw itself asks before a shell command, plugin action or system step.
          Choose what needs approval in <strong className="text-ink">Security rules</strong>.
        </div>
      </div>
    </>
  );
}
