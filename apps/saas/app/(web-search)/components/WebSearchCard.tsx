"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { CheckCircle2, ExternalLink, Globe, Loader2, ShieldAlert, ShieldCheck, Trash2, XCircle } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { IDLE, useFirewallChange, type Busy } from "@/app/(channels)/components/useFirewallChange";
import { closingCancels } from "@/app/(channels)/lib/firewall-change";
import { WEB_SEARCH_CATALOG, webSearchEntry, type WebSearchChangeView, type WebSearchProviderOption, type WebSearchView } from "../lib/web-search.schema";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import { StatusPill } from "@/app/(dashboard)/components/StatusPill";
import { codeViaLabel } from "@controlclaw/console-ui/lib/container-code";

/**
 * The organization's web search key: which paid provider its agents search with, or the key-free
 * default. One card, because OpenClaw takes one `tools.web.search.provider` per box — there is no
 * per-agent choice to make here, unlike the model providers next to it.
 */

const POLL_ACTIVE_MS = 3_000;
const POLL_IDLE_MS = 20_000;

type Dialog = { kind: "key"; provider: WebSearchProviderOption; replace: boolean } | { kind: "remove" } | null;

export interface WebSearchCardProps {
  initial: WebSearchView;
  live?: boolean;
}

export function WebSearchCard({ initial, live = true }: WebSearchCardProps) {
  const [view, setView] = useState<WebSearchView>(initial);
  const [dialog, setDialog] = useState<Dialog>(null);
  const lastPendingId = useRef<string | null>(initial.pending?.id ?? null);

  const refresh = useCallback(async () => {
    if (!live) return view;
    try {
      const fresh = await orpc.webSearch.get();
      setView(fresh);
      return fresh;
    } catch (error) {
      console.error("webSearch.get failed", error);
      return view;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live]);

  const change = useFirewallChange<WebSearchChangeView>({
    live,
    initial: initial.pending,
    onSettled: () => refresh(),
    rpc: { getChange: orpc.webSearch.getChange, confirm: orpc.webSearch.confirm, cancel: orpc.webSearch.cancel },
    blank: (changeId) => ({
      id: changeId,
      credentialId: null,
      provider: "tavily",
      kind: "add",
      summary: "",
      status: "queued",
      tofu: false,
      sentVia: null,
      attemptsLeft: null,
      expiresAt: null,
      error: null,
      createdAt: new Date().toISOString(),
      stuck: false,
    }),
  });
  const { tracking, state, setState } = change;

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

  // The code dialog takes over from the key dialog.
  useEffect(() => {
    if (tracking?.status === "awaiting_code") setDialog(null);
  }, [tracking?.status]);

  const codeChange = tracking?.status === "awaiting_code" ? tracking : null;
  const canAct = view.canManage && view.firewall.reachable && !tracking;
  const cred = view.credential;
  const activeName = cred ? webSearchEntry(cred.provider).name : null;

  let line: { text: string; tone: "allow" | "ask" | "block" | "muted" };
  if (!cred) line = { text: `Using the included provider (${view.defaultProvider})`, tone: "muted" };
  else if (cred.state === "pending") line = { text: "Waiting for the firewall to apply it", tone: "ask" };
  else if (cred.state === "failed") line = { text: cred.lastError ?? "Setup failed", tone: "block" };
  else line = { text: `Every agent searches with ${activeName}`, tone: "allow" };

  return (
    <div className="grid grid-cols-1 gap-3" data-testid="web-search-card">
      <div className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4 shadow-sm">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-brand-soft text-brand-ink">
            <Globe className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-ink">Web search</span>
              {activeName ? <span className="truncate text-xs text-ink-2">{activeName}</span> : null}
            </div>
            <div className="mt-0.5 text-xs text-ink-2">
              How your agents look things up. Without your own key, they use a free provider that’s slower and returns fewer results. A paid key gives
              better results and higher limits.
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <StatusPill tone={line.tone} data-testid="web-search-status">
            {line.text}
          </StatusPill>
          {cred?.hint ? (
            <span className="font-mono text-ink-2" title="Last characters of the key">
              key {cred.hint}
            </span>
          ) : null}
          {cred ? (
            <span className="inline-flex items-center gap-1 text-ink-2" title="The real key stays on your firewall. Agents only get a placeholder">
              <ShieldCheck className="h-3 w-3" /> proxy-held
            </span>
          ) : null}
        </div>

        {!view.firewall.reachable && (
          <div className="flex gap-2 rounded-xl border border-ask-border bg-ask-soft px-3 py-2 text-[13px] text-ask-fg" data-testid="web-search-no-firewall">
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div>
              Your firewall stores the search key. You can add one once your firewall is running.{" "}
              <Link href="/dashboard/firewall" className="font-medium underline">
                Firewall
              </Link>
            </div>
          </div>
        )}

        <div className="mt-auto flex flex-wrap gap-2 pt-1">
          {view.providers.map((p) => (
            <Button
              key={p.provider}
              size="sm"
              variant={cred?.provider === p.provider ? "outline" : cred ? "ghost" : "default"}
              disabled={!canAct}
              onClick={() => {
                setState(IDLE);
                setDialog({ kind: "key", provider: p, replace: !!cred });
              }}
              data-testid={`web-search-add-${p.provider}`}
            >
              {cred?.provider === p.provider ? `Replace the ${p.name} key` : cred ? `Use ${p.name} instead` : `Use ${p.name}`}
            </Button>
          ))}
          {cred ? (
            <Button size="sm" variant="outline" disabled={!canAct} onClick={() => setDialog({ kind: "remove" })} title="Remove the key" aria-label="Remove the key" data-testid="web-search-remove">
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          ) : null}
        </div>

        {tracking && tracking.status !== "awaiting_code" && (
          <div className="flex items-center gap-2 rounded-xl border border-line bg-bg-2 px-3 py-2 text-[13px] text-ink-2" data-testid="web-search-pending">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {state.note ?? "Sending the change to your firewall…"}
          </div>
        )}
        {state.error && !dialog && (
          <div className="flex items-start gap-2 rounded-xl border border-block-border bg-block-soft px-3 py-2 text-[13px] text-block-fg" data-testid="web-search-error">
            <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div className="flex-1">{state.error}</div>
            <button className="text-[12.5px] underline" onClick={() => setState(IDLE)}>
              Dismiss
            </button>
          </div>
        )}

        <AgentsLine agents={view.agents} defaultProvider={view.defaultProvider} />
      </div>

      <WebSearchHistory recent={view.recent} />

      <KeyDialog
        provider={dialog?.kind === "key" && !codeChange ? dialog.provider : null}
        replace={dialog?.kind === "key" ? dialog.replace : false}
        switchingFrom={dialog?.kind === "key" && cred && cred.provider !== dialog.provider.provider ? webSearchEntry(cred.provider).name : null}
        state={state}
        onClose={() => (closingCancels(tracking?.status) ? void change.cancel().then(() => setDialog(null)) : (setDialog(null), setState(IDLE)))}
        onSubmit={(secret) => {
          if (dialog?.kind !== "key") return;
          const provider = dialog.provider.provider;
          const replace = dialog.replace;
          void change.start(() => orpc.webSearch.addKey({ provider, secret, replace }), "Sending the key to your firewall…", { provider });
        }}
      />
      <ConfirmCodeDialog change={codeChange} state={state} onSubmit={change.confirm} onCancel={() => void change.cancel()} />

      <AlertDialog open={dialog?.kind === "remove"} onOpenChange={(o) => !o && setDialog(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove the {activeName} key?</AlertDialogTitle>
            <AlertDialogDescription>
              Your agents go back to the free provider ({view.defaultProvider}) and your firewall deletes the key. They can still search, with
              fewer results.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setDialog(null);
                void change.start(() => orpc.webSearch.removeKey(), "Removing the key…", { kind: "remove" });
              }}
              data-testid="web-search-remove-confirm"
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function AgentsLine({ agents, defaultProvider }: { agents: WebSearchView["agents"]; defaultProvider: string }) {
  if (agents.length === 0) return null;
  return (
    <ul className="divide-y divide-line border-t border-line pt-1" data-testid="web-search-agents">
      {agents.map((a) => (
        <li key={a.vmId} className="flex items-center gap-3 py-1.5 text-[13px]">
          <span className="min-w-0 flex-1 truncate text-ink">{a.displayName || a.name}</span>
          {a.state === "failed" ? (
            <span className="text-xs text-block" title={a.lastError ?? undefined}>
              not applied
            </span>
          ) : (
            <span className="font-mono text-xs text-ink-2">{a.provider ?? defaultProvider}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

function KeyDialog({
  provider,
  replace,
  switchingFrom,
  state,
  onClose,
  onSubmit,
}: {
  provider: WebSearchProviderOption | null;
  replace: boolean;
  switchingFrom: string | null;
  state: Busy;
  onClose: () => void;
  onSubmit: (secret: string) => void;
}) {
  const [secret, setSecret] = useState("");
  const open = !!provider;
  useEffect(() => {
    if (!open) setSecret("");
  }, [open]);
  const pattern = provider ? WEB_SEARCH_CATALOG.find((c) => c.id === provider.provider)?.keyPattern : null;
  const valid = secret.trim().length >= 8 && (!pattern || pattern.test(secret.trim()));
  return (
    <Dialog open={open} onOpenChange={(o) => !o && !state.busy && onClose()}>
      <DialogContent className="sm:max-w-[520px]" data-testid="web-search-dialog-key">
        <DialogHeader>
          <DialogTitle>{switchingFrom ? `Switch web search to ${provider?.name}` : replace ? `Replace the ${provider?.name} key` : `Use ${provider?.name} for web search`}</DialogTitle>
          <DialogDescription>
            {switchingFrom
              ? `Your agents stop searching with ${switchingFrom} and start using ${provider?.name}. Your firewall deletes the old key.`
              : replace
                ? "Once the change is applied, no agent uses the old key."
                : provider?.blurb}
          </DialogDescription>
        </DialogHeader>
        {provider?.keyHelp && <p className="text-[13.5px] text-ink-2">{provider.keyHelp}</p>}
        {provider?.keyUrl && (
          <a href={provider.keyUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[13px] font-medium text-brand-ink underline">
            Get a key <ExternalLink className="h-3 w-3" />
          </a>
        )}
        <div className="grid gap-1.5">
          <Label htmlFor="web-search-secret">API key</Label>
          <Input
            id="web-search-secret"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            placeholder={provider?.keyExample ?? "…"}
            autoComplete="off"
            spellCheck={false}
            type="password"
            data-testid="web-search-secret"
          />
        </div>
        <div className="flex gap-2 rounded-xl border border-line bg-bg-2 px-3 py-2 text-[12.5px] text-ink-2">
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            The key is sent to your firewall, which stores it encrypted. Agents get a placeholder, and the firewall replaces it with the real key on the way to the
            search provider. ControlClaw’s database stores only a hint.
          </span>
        </div>
        {state.error ? (
          <div className="rounded-xl border border-block-border bg-block-soft px-3 py-2 text-[13px] text-block-fg" data-testid="web-search-dialog-error">
            {state.error}
          </div>
        ) : state.note ? (
          <div className="flex items-center gap-2 text-[13px] text-ink-2">
            {state.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            {state.note}
          </div>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={state.busy}>
            Cancel
          </Button>
          <Button onClick={() => onSubmit(secret.trim())} disabled={!valid || state.busy} data-testid="web-search-key-submit">
            {state.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            {switchingFrom ? `Switch to ${provider?.name}` : replace ? "Replace key" : `Use ${provider?.name}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const STATUS_ICON: Record<WebSearchChangeView["status"], { Icon: React.ComponentType<{ className?: string }>; cls: string; label: string }> = {
  applied: { Icon: CheckCircle2, cls: "text-allow", label: "applied" },
  failed: { Icon: XCircle, cls: "text-block", label: "failed" },
  expired: { Icon: XCircle, cls: "text-ink-2", label: "expired" },
  cancelled: { Icon: XCircle, cls: "text-ink-2", label: "cancelled" },
  awaiting_code: { Icon: Loader2, cls: "text-ask", label: "waiting for the code" },
  queued: { Icon: Loader2, cls: "text-ink-2", label: "queued" },
};

export function WebSearchHistory({ recent }: { recent: WebSearchChangeView[] }) {
  if (recent.length === 0) return null;
  return (
    <div className="rounded-xl border border-line bg-surface p-4" data-testid="web-search-history">
      <div className="text-sm font-semibold text-ink">Recent web search changes</div>
      <ul className="mt-2 divide-y divide-line">
        {recent.map((c) => {
          const s = STATUS_ICON[c.status];
          return (
            <li key={c.id} className="flex items-center gap-3 py-2 text-[13px]">
              <s.Icon className={cn("h-4 w-4 shrink-0", s.cls)} />
              <span className="min-w-0 flex-1 truncate text-ink">{c.summary || c.kind}</span>
              <span className="text-xs text-ink-2">
                {s.label}
                {c.status === "applied" ? (c.tofu ? " · first use" : codeViaLabel(c.sentVia)) : ""}
                {c.error ? ` · ${c.error}` : ""}
              </span>
              <RelativeTime className="text-xs text-ink-2" date={c.createdAt} />
            </li>
          );
        })}
      </ul>
    </div>
  );
}
