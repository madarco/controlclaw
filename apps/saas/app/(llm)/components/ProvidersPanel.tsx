"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { CheckCircle2, Loader2, ShieldAlert, ShieldCheck, Sparkles, Star, Trash2, XCircle } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { Card, Disclosure, Sec } from "@/app/(dashboard)/components/console-ui";
import { Button } from "@/components/ui/button";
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
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import type { LlmChangeView, LlmProviderCard, LlmProvidersView } from "../lib/llm.schema";
import { CredentialCheckRow, useProviderSignIn } from "./ProviderSignIn";
import { IDLE, useLlmChange } from "./useLlmChange";
import { StatusPill } from "@/app/(dashboard)/components/StatusPill";
import { boxErrorMessage } from "@/lib/box-error";
import { codeViaLabel } from "@controlclaw/console-ui/lib/container-code";

const POLL_ACTIVE_MS = 3_000;
const POLL_IDLE_MS = 20_000;

export interface ProvidersPanelProps {
  initial: LlmProvidersView;
  live?: boolean;
}

export function ProvidersPanel({ initial, live = true }: ProvidersPanelProps) {
  const [view, setView] = useState<LlmProvidersView>(initial);
  const [removing, setRemoving] = useState<LlmProviderCard | null>(null);
  const lastPendingId = useRef<string | null>(initial.pending?.id ?? null);

  const refresh = useCallback(async () => {
    if (!live) return view;
    try {
      const fresh = await orpc.llm.listProviders();
      setView(fresh);
      return fresh;
    } catch (error) {
      console.error("llm.listProviders failed", error);
      return view;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live]);

  const change = useLlmChange({ live, initial: initial.pending, onSettled: () => refresh() });
  const { tracking, state, setState } = change;
  const signIn = useProviderSignIn(change);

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
  const canAct = view.canManage && view.firewall.reachable && !tracking;

  return (
    <div className="grid gap-4" data-testid="llm-providers-panel">
      {!view.firewall.reachable && (
        <div className="flex gap-3 rounded-xl border border-ask-border bg-ask-soft px-4 py-3 text-[13.5px] text-ask-fg" data-testid="llm-no-firewall">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            {view.firewall.state === "none" || view.firewall.state === "inactive"
              ? "You need a firewall to set up providers. Create a secured agent first: it comes with one."
              : view.firewall.state === "starting"
                ? "Your firewall is still starting. You can set up providers once it reports in."
                : "Your firewall hasn’t reported in recently. Provider changes wait until it does."}{" "}
            <Link href="/dashboard/firewall" className="font-medium underline">
              Open Firewall
            </Link>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2" data-tour="ai-providers">
        {view.providers.map((card) => (
          <ProviderCard
            key={card.provider}
            card={card}
            canAct={canAct}
            onAdd={() => signIn.open(card)}
            onChecked={() => void refresh()}
            onRemove={() => setRemoving(card)}
            onDefault={() => void orpc.llm.setDefault({ credentialId: card.credential!.id }).then(() => refresh())}
          />
        ))}
      </div>

      <AgentsOverview agents={view.agents} />

      {tracking && tracking.status !== "awaiting_code" && tracking.status !== "awaiting_login" && (
        <div className="flex items-center gap-2 rounded-xl border border-line bg-surface px-4 py-3 text-[13.5px] text-ink-2" data-testid="llm-change-pending">
          <Loader2 className="h-4 w-4 animate-spin" />
          {state.note ?? "Sending the change to your firewall…"}
        </div>
      )}
      {state.error && !signIn.dialogOpen && !removing && (
        <div className="flex items-start gap-2 rounded-xl border border-block-border bg-block-soft px-4 py-3 text-[13.5px] text-block-fg" data-testid="llm-change-error">
          <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="flex-1">{state.error}</div>
          <button className="text-[12.5px] underline" onClick={() => setState(IDLE)}>
            Dismiss
          </button>
        </div>
      )}

      <ChangeHistory recent={view.recent} />

      {signIn.dialogs}
      <ConfirmCodeDialog change={codeChange} state={state} onSubmit={change.confirm} onCancel={() => void change.cancel()} />

      <AlertDialog open={!!removing} onOpenChange={(o) => !o && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removing?.name ?? ""}?</AlertDialogTitle>
            <AlertDialogDescription>
              Agents using it stop answering with its models, and your firewall deletes the key.
              {removing?.credential?.agents ? ` ${removing.credential.agents} agent${removing.credential.agents === 1 ? " uses" : "s use"} it now.` : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!removing?.credential) return;
                const credentialId = removing.credential.id;
                const provider = removing.provider;
                setRemoving(null);
                void change.start(() => orpc.llm.removeCredential({ credentialId }), "Removing…", { provider, kind: "remove" });
              }}
              data-testid="llm-remove-confirm"
            >
              Remove provider
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function ProviderCard({
  card,
  canAct,
  onAdd,
  onRemove,
  onDefault,
  onChecked,
}: {
  card: LlmProviderCard;
  canAct: boolean;
  onAdd: () => void;
  onRemove: () => void;
  onDefault: () => void;
  onChecked: () => void;
}) {
  const c = card.credential;
  let line: { text: string; tone: "allow" | "ask" | "block" | "muted" };
  if (!c) line = { text: "Not set up", tone: "muted" };
  else if (c.state === "pending") line = { text: "Waiting for the firewall to apply it", tone: "ask" };
  else if (c.state === "failed") line = { text: c.lastError ?? "Setup failed", tone: "block" };
  else if (!card.forAgents) line = { text: "Ready for the firewall’s AI review", tone: "allow" };
  else line = { text: c.agents === 0 ? "Ready, not used by any agent yet" : `Used by ${c.agents} agent${c.agents === 1 ? "" : "s"}`, tone: "allow" };
  const isCodex = card.provider === "openai_codex";
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4 shadow-sm" data-testid={`llm-card-${card.provider}`}>
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-brand-soft text-brand-ink">
          <Sparkles className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-ink">{card.name}</span>
            {c?.isDefault ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-brand-soft px-2 py-0.5 text-[11px] font-medium text-brand-ink" title="New agents get this provider">
                <Star className="h-3 w-3" /> default
              </span>
            ) : null}
            {c?.label ? <span className="truncate text-xs text-ink-2">{c.label}</span> : null}
          </div>
          <div className="mt-0.5 text-xs text-ink-2">{card.blurb}</div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <StatusPill tone={line.tone} data-testid={`llm-status-${card.provider}`}>
          {line.text}
        </StatusPill>
        {c?.hint ? (
          <span className="font-mono text-ink-2" title={isCodex ? "The ChatGPT account" : "Last characters of the key"}>
            {isCodex ? c.hint : `key ${c.hint}`}
          </span>
        ) : null}
        {c && c.mode === "placeholder" && card.forAgents ? (
          <span className="inline-flex items-center gap-1 text-ink-2" title="The real secret stays on your firewall; agents get a placeholder">
            <ShieldCheck className="h-3 w-3" /> proxy-held
          </span>
        ) : null}
      </div>
      {c && c.state !== "pending" ? <CredentialCheckRow credential={c} disabled={!canAct} onDone={onChecked} data-testid={`llm-check-${card.provider}`} /> : null}
      <div className="mt-auto flex gap-2 pt-1">
        <Button size="sm" variant={c ? "outline" : "default"} className="flex-1" disabled={!canAct} onClick={onAdd} data-testid={`llm-add-${card.provider}`}>
          {c ? (isCodex ? "Sign in again" : "Replace key") : isCodex ? "Sign in with ChatGPT" : "Add key"}
        </Button>
        {c && !c.isDefault && c.state === "active" && card.forAgents ? (
          <Button size="sm" variant="outline" disabled={!canAct} onClick={onDefault} title="Make default for new agents" aria-label={`Make ${card.name} the default for new agents`} data-testid={`llm-default-${card.provider}`}>
            <Star className="h-3.5 w-3.5" />
          </Button>
        ) : null}
        {c ? (
          <Button size="sm" variant="outline" disabled={!canAct} onClick={onRemove} title="Remove" aria-label={`Remove ${card.name}`} data-testid={`llm-remove-${card.provider}`}>
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function AgentsOverview({ agents }: { agents: LlmProvidersView["agents"] }) {
  return (
    <Sec
      title="Models by agent"
      sub="Set each agent’s main model, and an optional fallback, on its own page. New agents start with the default provider."
      data-testid="llm-agents"
      data-tour="llm-agents"
    >
      <Card className="px-4 py-2">
      {agents.length === 0 ? (
        <div className="py-2 text-[13px] text-ink-2">No agents yet.</div>
      ) : (
        <ul className="divide-y divide-line">
          {agents.map((a) => (
            <li key={a.vmId} className="flex items-center gap-3 py-2 text-[13.5px]">
              <span className="min-w-0 flex-1 truncate text-ink">{a.displayName || a.name}</span>
              <span className="text-xs text-ink-2">
                {a.primaryLabel ?? "no model"}
                {a.fallbackLabel ? <span className="text-ink-2/70"> · fallback {a.fallbackLabel}</span> : null}
              </span>
              <Link href={`/dashboard/agents/${a.vmId}/model`} className="text-xs font-medium underline" aria-label={`Change model for ${a.displayName || a.name}`} data-testid="llm-agent-link">
                Change
              </Link>
            </li>
          ))}
        </ul>
      )}
      </Card>
    </Sec>
  );
}

const STATUS_ICON: Record<LlmChangeView["status"], { Icon: React.ComponentType<{ className?: string }>; cls: string; label: string }> = {
  applied: { Icon: CheckCircle2, cls: "text-allow", label: "applied" },
  failed: { Icon: XCircle, cls: "text-block", label: "failed" },
  expired: { Icon: XCircle, cls: "text-ink-2", label: "expired" },
  cancelled: { Icon: XCircle, cls: "text-ink-2", label: "cancelled" },
  awaiting_code: { Icon: Loader2, cls: "text-ask", label: "waiting for the code" },
  awaiting_login: { Icon: Loader2, cls: "text-ask", label: "waiting for the OpenAI sign-in" },
  queued: { Icon: Loader2, cls: "text-ink-2", label: "queued" },
};

export function ChangeHistory({ recent }: { recent: LlmChangeView[] }) {
  if (recent.length === 0) return null;
  const failed = recent.filter((c) => c.status === "failed").length;
  return (
    <Disclosure
      title="Recent changes"
      meta={failed > 0 ? `${recent.length} · ${failed} failed` : String(recent.length)}
      data-testid="llm-history"
      className="min-w-0"
    >
      <ul className="divide-y divide-line">
        {recent.map((c) => {
          const s = STATUS_ICON[c.status];
          return (
            // The status line can carry a whole sentence (why the agent refused), so it wraps,
            // and on a phone it takes its own row under the summary.
            <li key={c.id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 py-2 text-[13px]">
              <s.Icon className={cn("h-4 w-4 shrink-0", s.cls)} />
              <span className="min-w-0 flex-1 truncate text-ink">{c.summary || c.kind}</span>
              <span className="min-w-0 text-xs text-ink-2 max-sm:order-last max-sm:basis-full max-sm:pl-7 sm:max-w-[50%]">
                {s.label}
                {c.status === "applied" ? (c.tofu ? " · first use" : c.withNewAgent ? " · with the new agent, no code" : codeViaLabel(c.sentVia)) : ""}
                {c.error ? ` · ${boxErrorMessage(c.error) ?? c.error}` : ""}
              </span>
              <RelativeTime className="shrink-0 text-xs text-ink-2" date={c.createdAt} />
            </li>
          );
        })}
      </ul>
    </Disclosure>
  );
}
