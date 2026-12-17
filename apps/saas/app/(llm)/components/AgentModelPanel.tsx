"use client";

import { NativeSelect } from "@/components/ui/native-select";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Brain, KeyRound, Loader2, ShieldAlert, Sparkles, XCircle } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { RefreshButton } from "@/app/(channels)/components/ChannelBits";
import {
  LLM_CATALOG,
  bareModelRef,
  catalogEntry,
  failedSlotCredentials,
  isForAgents,
  isIncluded,
  memorySearchLine,
  modelDisplayName,
  providerCard,
  type AgentLlmBindingView,
  type AgentLlmView,
  type LlmCredentialView,
} from "../lib/llm.schema";
import type { AgentLlmRole } from "@/lib/db/schema/llm";
import { agentModelOptions } from "../lib/model-choices";
import { ChangeHistory } from "./ProvidersPanel";
import { IDLE, useLlmChange } from "./useLlmChange";
import { CredentialCheckRow, fixLabel, stoppedWorkingTitle, useProviderSignIn } from "./ProviderSignIn";
import { StatusPill } from "@/app/(dashboard)/components/StatusPill";

/**
 * One agent's two model slots: the main model it answers with and an optional fallback. Each slot
 * is a provider (from the organisation's credentials) plus a model (from the agent's own OpenClaw
 * catalog), applied as one change through the firewall.
 *
 * Self-contained on purpose: the agent settings page embeds it as a section, so it takes only the
 * server-rendered view and whether it may poll.
 */

const POLL_ACTIVE_MS = 3_000;
const POLL_IDLE_MS = 20_000;

const SLOTS: Array<{ role: AgentLlmRole; title: string; blurb: string }> = [
  { role: "primary", title: "Main model", blurb: "The model the agent answers with. Without it, the agent can’t answer." },
  { role: "secondary", title: "Fallback model", blurb: "Optional. The agent switches to it when the main model is down or out of quota." },
];

export interface AgentModelPanelProps {
  initial: AgentLlmView;
  live?: boolean;
}

export function AgentModelPanel({ initial, live = true }: AgentModelPanelProps) {
  const [view, setView] = useState<AgentLlmView>(initial);
  const vmId = initial.vm.id;
  const lastPendingId = useRef<string | null>(initial.pending?.id ?? null);

  const refresh = useCallback(async () => {
    if (!live) return view;
    try {
      const fresh = await orpc.llm.listAgent({ vmId });
      setView(fresh);
      return fresh;
    } catch (error) {
      console.error("llm.listAgent failed", error);
      return view;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, vmId]);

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
    // The server leaves the live read deferred, so this first ask is the one that fills the
    // section in: no delay.
    timer = setTimeout(loop, initial.live.boxRead === "deferred" ? 0 : POLL_ACTIVE_MS);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
  const usable = view.credentials.filter((c) => isForAgents(catalogEntry(c.provider)) && (c.state === "active" || view.bindings.some((b) => b.credentialId === c.id)));
  const primary = view.bindings.find((b) => b.role === "primary") ?? null;
  const stopped = failedSlotCredentials(view);
  const onChecked = () => void refresh();

  const apply = (credentialId: string, model: string, role: AgentLlmRole) =>
    void change.start(() => orpc.llm.bindModel({ vmId, credentialId, model, role }), role === "primary" ? "Setting the main model…" : "Setting the fallback…", { vmId });

  return (
    <div className="grid gap-4" data-testid="agent-model-panel">
      {!view.firewall.reachable && (
        <div className="flex gap-3 rounded-xl border border-ask-border bg-ask-soft px-4 py-3 text-[13.5px] text-ask-fg" data-testid="llm-no-firewall">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            You can’t change the model while your firewall isn’t reporting in.{" "}
            <Link href="/dashboard/firewall" className="font-medium underline">
              Open Firewall
            </Link>
          </div>
        </div>
      )}

      {view.includedPaused && (
        <div className="flex gap-3 rounded-xl border border-ask-border bg-ask-soft px-4 py-3 text-[13.5px] text-ask-fg" data-testid="llm-included-paused">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            ControlClaw has paused included AI and is restoring it. Until then, this agent can’t answer with it. To keep the agent answering, pick one of your own providers
            below.
          </div>
        </div>
      )}

      {stopped.map((c) => (
        <StoppedWorking key={c.id} credential={c} canManage={view.canManage} canAct={canAct} onFix={() => signIn.open(providerCard(c.provider, c))} onChecked={onChecked} />
      ))}

      <LiveLine view={view} primary={primary} onRetry={refresh} />
      <MemoryLine view={view} />

      {usable.length === 0 ? (
        <div className="rounded-xl border border-line bg-surface p-6 text-center" data-testid="agent-model-empty">
          <Sparkles className="mx-auto h-6 w-6 text-ink-2" />
          <div className="mt-2 text-sm font-semibold text-ink">No model provider yet</div>
          <p className="mx-auto mt-1 max-w-md text-[13.5px] text-ink-2">
            The agent can’t answer until your organization has one. Add an OpenAI key, sign in with ChatGPT, or add another provider.
          </p>
          <Button asChild size="sm" className="mt-3">
            <Link href="/settings/ai-models">Set up a provider</Link>
          </Button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {SLOTS.map((slot) => (
            <SlotCard
              key={slot.role}
              slot={slot}
              binding={view.bindings.find((b) => b.role === slot.role) ?? null}
              credentials={usable}
              canManage={view.canManage}
              onChecked={onChecked}
              models={view.live.models}
              canAct={canAct}
              onApply={(credentialId, model) => apply(credentialId, model, slot.role)}
              onRemove={(credentialId) => void change.start(() => orpc.llm.unbind({ vmId, credentialId }), "Removing the fallback…", { vmId, kind: "unbind" })}
            />
          ))}
        </div>
      )}

      {tracking && tracking.status !== "awaiting_code" && (
        <div className="flex items-center gap-2 rounded-xl border border-line bg-surface px-4 py-3 text-[13.5px] text-ink-2" data-testid="llm-change-pending">
          <Loader2 className="h-4 w-4 animate-spin" />
          {state.note ?? "Sending the change to your firewall…"}
        </div>
      )}
      {state.error && !signIn.dialogOpen && (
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
    </div>
  );
}

/**
 * A sign-in or key this agent's model uses that stopped working (`failedSlotCredentials`): the agent
 * can't answer with it. The same "Sign in again" / "Replace key" flow as the AI models page, and a
 * Check to see whether it works now.
 */
function StoppedWorking({
  credential,
  canManage,
  canAct,
  onFix,
  onChecked,
}: {
  credential: LlmCredentialView;
  canManage: boolean;
  canAct: boolean;
  onFix: () => void;
  onChecked: () => void;
}) {
  const name = catalogEntry(credential.provider).name;
  // The included AI tokens are ControlClaw's own key: nothing for a person to sign in to.
  const fixable = !isIncluded(credential.provider);
  return (
    <div className="grid gap-3 rounded-xl border border-block-border bg-block-soft px-4 py-3 text-[13.5px] text-block-fg" data-testid={`agent-model-stopped-${credential.provider}`}>
      <div className="flex gap-3">
        <KeyRound className="mt-0.5 h-4 w-4 shrink-0" />
        <div className="min-w-0">
          <div className="font-semibold">{stoppedWorkingTitle(credential, name)}</div>
          <p className="mt-0.5">
            This agent can’t use {name} until {credential.kind === "oauth" ? "someone signs in again" : "the key is replaced"}.
            {credential.lastError ? ` ${credential.lastError}` : ""}
            {!canManage && fixable ? " Ask an owner or admin to fix it." : ""}
          </p>
        </div>
      </div>
      {canManage && fixable ? (
        <div className="flex flex-wrap items-start gap-2 pl-7">
          <Button size="sm" disabled={!canAct} onClick={onFix} data-testid={`agent-model-fix-${credential.provider}`}>
            {fixLabel(credential)}
          </Button>
          <CredentialCheckRow credential={credential} disabled={!canAct} onDone={onChecked} className="min-w-0 flex-1" data-testid={`agent-model-check-stopped-${credential.provider}`} />
        </div>
      ) : null}
    </div>
  );
}

function LiveLine({ view, primary, onRetry }: { view: AgentLlmView; primary: AgentLlmBindingView | null; onRetry: () => Promise<unknown> }) {
  const s = view.live.status;
  let text: string;
  let tone: "allow" | "ask" | "muted" = "muted";
  let retry = false;
  if (view.vm.status !== "running") text = "The agent isn’t running, so ControlClaw can’t read its model.";
  // The page renders from the database and this line fills in when the box answers, so "asked and
  // got nothing" has to be told apart from "still asking" — one of them is worth a Try again.
  else if (view.live.boxRead === "deferred") text = "Reading the agent…";
  else if (view.live.boxRead === "unreachable") {
    text = "The agent didn’t answer, so ControlClaw couldn’t read its current model.";
    tone = "ask";
    retry = true;
  }
  else if (!s?.primary) {
    text = "The agent has no model yet. Pick one below.";
    tone = primary ? "ask" : "muted";
  } else if (primary && bareModelRef(s.primary) !== primary.model) {
    text = `The agent answers with ${bareModelRef(s.primary)}; ${primary.model} is not applied yet.`;
    tone = "ask";
  } else {
    const fallbacks = s.fallbacks.map(bareModelRef);
    text = `The agent answers with ${bareModelRef(s.primary)}${fallbacks.length ? `, falling back to ${fallbacks.join(", ")}` : ""}.`;
    tone = "allow";
  }
  const TONE = { allow: "text-allow", ask: "text-ask", muted: "text-ink-2" };
  return (
    <div
      className={cn("flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface px-4 py-3 text-[13.5px]", TONE[tone])}
      data-testid="agent-model-live"
    >
      {view.live.boxRead === "deferred" && view.vm.status === "running" ? (
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
      ) : (
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" />
      )}
      <span>{text}</span>
      {retry ? <RefreshButton onRefresh={onRetry} label="Try again" testId="agent-model-retry" /> : null}
    </div>
  );
}

/**
 * How the agent searches what it remembers. Read from the box so it says what is actually there,
 * and skipped entirely when the box did not answer — there is a line above saying so already.
 */
function MemoryLine({ view }: { view: AgentLlmView }) {
  if (!view.live.memory) return null;
  return (
    <div className="flex items-center gap-2 px-4 text-[12.5px] text-ink-2" data-testid="agent-memory-search">
      <Brain className="h-3.5 w-3.5 shrink-0" />
      <span>{memorySearchLine(view.live.memory)}</span>
    </div>
  );
}

/**
 * One slot. The model list comes from the agent's own OpenClaw; for OpenAI, ChatGPT and Anthropic a
 * box that cannot list yet offers the console's hand-kept list, and any other provider its default
 * model. Picking another provider preselects that provider's default.
 */
function SlotCard({
  slot,
  binding,
  credentials,
  canManage,
  onChecked,
  models,
  canAct,
  onApply,
  onRemove,
}: {
  slot: { role: AgentLlmRole; title: string; blurb: string };
  binding: AgentLlmBindingView | null;
  credentials: LlmCredentialView[];
  canManage: boolean;
  onChecked: () => void;
  models: AgentLlmView["live"]["models"];
  canAct: boolean;
  onApply: (credentialId: string, model: string) => void;
  onRemove: (credentialId: string) => void;
}) {
  const boundId = binding ? credentials.find((c) => c.id === binding.credentialId)?.id : undefined;
  const [credentialId, setCredentialId] = useState<string>(boundId ?? "");
  const [model, setModel] = useState<string>(binding?.model ?? "");

  useEffect(() => {
    setCredentialId(boundId ?? "");
    setModel(binding?.model ?? "");
  }, [boundId, binding?.model]);

  const credential = credentials.find((c) => c.id === credentialId) ?? null;
  const entry = credential ? catalogEntry(credential.provider) : null;
  // The agent's catalog when it answered, else the console's hand-kept list (model-choices.ts).
  const options = useMemo(() => (entry ? agentModelOptions(entry, models[entry.openclawProvider], model) : []), [entry, models, model]);

  // A provider the slot did not hold starts on that provider's default model.
  const pickProvider = (id: string) => {
    setCredentialId(id);
    const next = credentials.find((c) => c.id === id);
    setModel(!next ? "" : id === boundId && binding ? binding.model : catalogEntry(next.provider).defaultModel);
  };

  // The credential the slot holds now, whatever the pickers above it say.
  const held = binding ? (credentials.find((c) => c.id === binding.credentialId) ?? null) : null;
  let line: { text: string; tone: "allow" | "ask" | "block" | "muted" };
  if (!binding) line = { text: slot.role === "primary" ? "Not set: the agent can’t answer" : "No fallback", tone: slot.role === "primary" ? "ask" : "muted" };
  // Sent, but the box did not answer in time: its next report says whether it took it.
  else if (binding.state === "pending" && binding.confirming) line = { text: "Confirming with the agent…", tone: "ask" };
  else if (binding.state === "pending") line = { text: "Waiting for the firewall to apply it", tone: "ask" };
  // Still being re-sent to a box that did not answer in time: not a failure yet.
  else if (binding.state === "failed" && binding.retrying) line = { text: "Applying model…", tone: "ask" };
  else if (binding.state === "failed") line = { text: binding.lastError ?? "Not applied", tone: "block" };
  // Applied, but the sign-in or key under it stopped working: the agent can't answer with it.
  else if (held?.state === "failed") line = { text: stoppedWorkingTitle(held, catalogEntry(held.provider).name), tone: "block" };
  else line = { text: `${catalogEntry(binding.provider).name} · ${modelDisplayName(binding.model, binding.provider)}`, tone: "allow" };

  // A binding the firewall could not apply can be sent again unchanged, so Apply stays on for it.
  const dirty = !!credential && !!model && (credentialId !== boundId || model !== binding?.model || binding?.state === "failed");

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4 shadow-sm" data-testid={`agent-model-slot-${slot.role}`}>
      <div>
        <div className="text-sm font-semibold text-ink">{slot.title}</div>
        <p className="mt-0.5 text-xs text-ink-2">{slot.blurb}</p>
      </div>
      <StatusPill tone={line.tone} className="w-fit text-xs" data-testid={`agent-model-status-${slot.role}`}>
        {line.text}
      </StatusPill>
      {held && held.state === "active" && canManage ? (
        <CredentialCheckRow credential={held} disabled={!canAct} onDone={onChecked} data-testid={`agent-model-check-${slot.role}`} />
      ) : null}
      <label className="grid gap-1 text-xs text-ink-2">
        Provider
        <NativeSelect
          className="h-9 rounded-md border border-line bg-bg px-2 text-[13px] text-ink"
          value={credentialId}
          onChange={(e) => pickProvider(e.target.value)}
          disabled={!canAct}
          data-testid={`agent-model-provider-${slot.role}`}
        >
          <option value="">Pick a provider</option>
          {credentials.map((c) => (
            <option key={c.id} value={c.id}>
              {LLM_CATALOG.find((e) => e.id === c.provider)!.name}
              {c.hint ? ` · ${c.hint}` : ""}
            </option>
          ))}
        </NativeSelect>
      </label>
      <label className="grid gap-1 text-xs text-ink-2">
        Model
        <NativeSelect
          className="h-9 rounded-md border border-line bg-bg px-2 text-[13px] text-ink"
          value={model}
          onChange={(e) => setModel(e.target.value)}
          disabled={!canAct || !credential}
          data-testid={`agent-model-select-${slot.role}`}
        >
          {options.length === 0 ? <option value="">Pick a provider first</option> : null}
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </NativeSelect>
      </label>
      <div className="mt-auto flex flex-wrap gap-2 pt-1">
        <Button size="sm" className="flex-1" disabled={!canAct || !dirty} onClick={() => onApply(credentialId, model)} data-testid={`agent-model-apply-${slot.role}`}>
          Apply model
        </Button>
        {slot.role === "secondary" && binding ? (
          <Button size="sm" variant="outline" disabled={!canAct} onClick={() => onRemove(binding.credentialId)} data-testid="agent-model-remove-fallback">
            Remove fallback
          </Button>
        ) : null}
      </div>
    </div>
  );
}
