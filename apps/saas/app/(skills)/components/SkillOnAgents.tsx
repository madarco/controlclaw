"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { orpc } from "@/lib/orpc.client";
import { ConfirmCodeDialog, type CodeSubmit } from "@/app/(channels)/components/ChannelDialogs";
import { CodeConfirmError, type CodeDialogPhase } from "@/app/(channels)/lib/code-dialog";
import { IMPORTED_WORDS } from "../lib/org-skills.schema";
import { INSTALL_AGENT_LABEL, INSTALL_CODE_NOTE, INSTALL_CODE_NOTE_NOTES, ON_AGENTS_WORDS, type SkillAgentRow, type SkillAgentsView, type SkillInstallView } from "../lib/skill-apply.schema";

/**
 * A skill on agents that already run (docs/features/skills.md, "Install on agents"): pick agents,
 * install with one confirmation code for the list, see how each went; and remove it from agents.
 * Everything shown comes from the view. The component keeps only which agents are ticked.
 */

export type RemoveResult = { vmId: string; result: "removed" | "changed" | "failed"; message: string | null };
export type OnAgentsActions = {
  onInstall: (vmIds: string[]) => Promise<void>;
  /** Sends the code; settles when the firewall has answered (`ConfirmCodeDialog`'s contract). */
  onConfirmCode: CodeSubmit;
  onCancel: () => Promise<void>;
  onRemove: (vmIds: string[], evenIfChanged?: boolean) => Promise<RemoveResult[]>;
};

const HAS = (a: SkillAgentRow, current: number) => (a.has === "this" ? `Has version ${a.hasVersion ?? current}, the current one` : a.has === "older" ? `Has version ${a.hasVersion ?? "?"}, an older one` : "Doesn’t have it");
const CANNOT = (can: SkillAgentRow["can"], a: string): string | undefined =>
  can === "not-running" ? "Not running: start it to install" : can === "old-software" ? `Update the agent first: its software can’t install ${a} with a code yet` : undefined;
const PHASE: Record<SkillInstallView["phase"], string> = {
  preparing: "Asking the agents to get it ready. This takes up to 3 minutes…",
  sending: "Asking your firewall to send the confirmation code…",
  awaiting_code: "Waiting for the confirmation code…",
  checking: "Checking the code…",
  installing: "The agents are installing it…",
  done: "The install has finished.",
  failed: "Not installed.",
  cancelled: "Cancelled. Nothing was installed.",
};
const OPEN: SkillInstallView["phase"][] = ["preparing", "sending", "awaiting_code", "checking", "installing"];
const NOT_BUSY = { busy: false, error: null, note: null };

export function SkillOnAgents({ view, actions, codeDialogPhase, compact = false }: { view: SkillAgentsView; actions?: OnAgentsActions; /** Demo pages only: the code dialog’s state. */ codeDialogPhase?: CodeDialogPhase; /** On an agent’s own page: only how the install is going and its code dialog, with no list to tick. */ compact?: boolean }) {
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removed, setRemoved] = useState<RemoveResult[] | null>(null);
  const install = view.install;
  const words = ON_AGENTS_WORDS[view.kind];
  const open = !!install && OPEN.includes(install.phase);
  const pickable = (a: SkillAgentRow) => a.can === "ok" || a.has !== "none";
  const chosen = view.agents.filter((a) => picked.has(a.vmId));
  const toInstall = chosen.filter((a) => a.can === "ok");
  const toRemove = chosen.filter((a) => a.has !== "none");
  const nameOf = (vmId: string) => view.agents.find((a) => a.vmId === vmId)?.name ?? "an agent";

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error && e.message && e.message.length < 400 ? e.message : "That didn’t work. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  };
  const toggle = (vmId: string) =>
    setPicked((before) => {
      const next = new Set(before);
      if (next.has(vmId)) next.delete(vmId);
      else next.add(vmId);
      return next;
    });

  // "Update" when every agent that would get it has an older version; "Install" as soon as one has none.
  const verb = toInstall.length && toInstall.every((a) => a.has === "older") ? "Update" : "Install";

  return (
    <div data-testid="skill-on-agents">
      {compact ? null : <div className="text-[13px] font-semibold text-ink">On agents that already run</div>}
      <p className={compact ? "hidden" : "mt-0.5 max-w-[78ch] text-[13px] text-ink-2"}>
        {view.canManage
          ? `Tick agents to install version ${view.version} on them, or to remove ${words.it} from them. An agent installs ${view.kind === "notes" ? "them" : "it"} only after your confirmation code. Removing needs no code.`
          : `Which of your organization’s agents have ${words.this}. Owners and admins install and remove ${view.kind === "notes" ? "them" : "it"}.`}
      </p>

      {view.imported && view.canManage ? (
        <p className="mt-2 max-w-[78ch] rounded-[10px] border border-ask bg-ask-soft px-3 py-2 text-[13px] text-ink" data-testid="skill-on-agents-imported">
          <span className="font-semibold">{IMPORTED_WORDS}.</span> Installing sends its files to the agents you tick. Read them on this page first, including the ones that can be run.
        </p>
      ) : null}
      {compact ? null : view.agents.length ? (
        <ul className="mt-3 divide-y divide-line rounded-[10px] border border-line" data-testid="skill-on-agents-list">
          {view.agents.map((a) => (
            <li key={a.vmId} className="flex flex-wrap items-start gap-x-3 gap-y-0.5 px-3 py-2 text-[13px]" data-testid="skill-on-agents-row" data-can={a.can} data-has={a.has}>
              {view.canManage ? (
                <input
                  type="checkbox"
                  className="mt-[3px] h-4 w-4 shrink-0 accent-current"
                  checked={picked.has(a.vmId)}
                  disabled={!pickable(a) || busy || open || !actions}
                  onChange={() => toggle(a.vmId)}
                  aria-label={`Choose ${a.name}`}
                  data-testid="skill-on-agents-pick"
                />
              ) : null}
              <Link href={`/dashboard/agents/${a.vmId}#skills`} className="min-w-0 flex-1 basis-[10rem] font-medium text-ink [overflow-wrap:anywhere] hover:underline">
                {a.name}
              </Link>
              <span className="min-w-0 basis-full text-ink-2 [overflow-wrap:anywhere] sm:basis-auto sm:text-right">
                {HAS(a, view.version)}
                {CANNOT(a.can, words.a) && a.has !== "this" ? ` · ${CANNOT(a.can, words.a)}` : ""}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 text-[13px] text-ink-2" data-testid="skill-on-agents-none">
          Your organization has no agents yet.
        </p>
      )}

      {!compact && view.canManage && view.agents.length ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {/* A firewall that cannot send a skill's code: no Install to press, only where to fix it (below). */}
          {view.codeHow === "firewall-old" ? null : (
            <Button size="sm" disabled={busy || open || !actions || toInstall.length === 0} onClick={() => void act(async () => { setRemoved(null); await actions!.onInstall(toInstall.map((a) => a.vmId)); setPicked(new Set()); })} data-testid="skill-on-agents-install">
              {toInstall.length ? `${verb} on ${toInstall.length === 1 ? toInstall[0]!.name : `${toInstall.length} agents`}` : "Install on agents"}
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={busy || open || !actions || toRemove.length === 0} onClick={() => void act(async () => { setRemoved(await actions!.onRemove(toRemove.map((a) => a.vmId))); setPicked(new Set()); })} data-testid="skill-on-agents-remove">
            {toRemove.length ? `Remove from ${toRemove.length === 1 ? toRemove[0]!.name : `${toRemove.length} agents`}` : "Remove from agents"}
          </Button>
          {busy ? <Loader2 className="h-4 w-4 animate-spin text-ink-2" /> : null}
        </div>
      ) : null}
      {(!compact || view.codeHow !== "code") && view.canManage && view.codeHow && view.agents.length && (view.codeHow === "firewall-old" || view.agents.some((a) => a.can === "ok")) && !open ? (
        <p className="mt-2 max-w-[78ch] text-[12.5px] text-ink-2" data-testid="skill-on-agents-code-note">
          {(view.kind === "notes" ? INSTALL_CODE_NOTE_NOTES : INSTALL_CODE_NOTE)[view.codeHow]}{" "}
          {view.codeHow === "firewall-old" ? (
            <Link href="/dashboard/firewall" className="underline underline-offset-[3px]" data-testid="skill-on-agents-update-firewall">
              Update your firewall
            </Link>
          ) : null}
        </p>
      ) : null}
      {error ? (
        <p className="mt-2 max-w-[78ch] text-[12.5px] text-block-fg" data-testid="skill-on-agents-error">
          {error}
        </p>
      ) : null}

      {install && install.phase !== "cancelled" ? (
        <div className="mt-4 rounded-[10px] border border-line bg-bg-2 px-3 py-3 text-[13px]" data-testid="skill-install" data-phase={install.phase}>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            {open ? <Loader2 className="h-3.5 w-3.5 animate-spin text-ink-2" /> : null}
            <span className="font-semibold text-ink">
              {install.phase === "failed" ? (install.error ?? PHASE.failed) : PHASE[install.phase]}
              {install.version ? ` Version ${install.version}.` : ""}
            </span>
            {open && install.phase !== "installing" && actions ? (
              <button type="button" className="font-medium text-ink underline underline-offset-[3px] disabled:opacity-60" disabled={busy} onClick={() => void act(() => actions.onCancel())} data-testid="skill-install-cancel">
                Cancel
              </button>
            ) : null}
          </div>
          {install.noCode ? (
            <p className="mt-1 max-w-[78ch] text-ask-fg" data-testid="skill-install-no-code">
              No confirmation code was sent: nobody in your organization is approved on a chat channel.{" "}
              <Link href="/dashboard/firewall#code-recipients" className="underline underline-offset-[3px]">
                Set who gets codes
              </Link>
            </p>
          ) : null}
          <ul className="mt-2 space-y-1" data-testid="skill-install-agents">
            {install.agents.map((a) => (
              <li key={a.vmId} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5" data-state={a.state}>
                <span className="min-w-0 font-medium text-ink [overflow-wrap:anywhere]">{a.name}</span>
                <span className={a.state === "failed" || a.state === "no-answer" ? "text-block-fg" : a.state === "installed" || a.state === "kept" ? "text-allow-fg" : "text-ink-2"}>
                  {INSTALL_AGENT_LABEL[a.state]}
                  {a.why ? `: ${a.why}` : ""}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {removed?.length ? (
        <ul className="mt-4 space-y-1 rounded-[10px] border border-line bg-bg-2 px-3 py-3 text-[13px]" data-testid="skill-remove-results">
          {removed.map((r) => (
            <li key={r.vmId} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5" data-result={r.result}>
              <span className="min-w-0 font-medium text-ink [overflow-wrap:anywhere]">{nameOf(r.vmId)}</span>
              <span className={`min-w-0 [overflow-wrap:anywhere] ${r.result === "removed" ? "text-allow-fg" : "text-block-fg"}`}>{r.result === "removed" ? "Removed" : (r.message ?? "Not removed")}</span>
            </li>
          ))}
        </ul>
      ) : null}

      <ConfirmCodeDialog
        change={install && (install.phase === "awaiting_code" || install.phase === "checking") ? { id: install.id, summary: `${install.summary ?? `Install ${words.this}`}${view.imported ? `. ${IMPORTED_WORDS}` : ""}`, sentVia: install.sentVia, expiresAt: install.expiresAt, attemptsLeft: install.attemptsLeft } : null}
        state={NOT_BUSY}
        onSubmit={actions?.onConfirmCode ?? (() => undefined)}
        onCancel={() => void act(async () => actions?.onCancel())}
        initialPhase={codeDialogPhase}
        sender="Your firewall"
      />
    </div>
  );
}

/** The card, live: it asks again every few seconds while an install is open. */
export function SkillOnAgentsLive({ skillId, initial, only, onOver }: { skillId: string; initial?: SkillAgentsView | null; /** On one agent’s page: start the install for this agent at once and show only how it goes. */ only?: string; /** An install ended. */ onOver?: () => void }) {
  const [view, setView] = useState<SkillAgentsView | null>(initial ?? null);
  const [failed, setFailed] = useState(false);
  const latest = useRef<SkillAgentsView | null>(view);
  const load = useCallback(async () => {
    try {
      const next = await orpc.skills.onAgents.get({ skillId });
      latest.current = next;
      setView(next);
      setFailed(false);
      return next;
    } catch {
      setFailed(true);
      return null;
    }
  }, [skillId]);
  const open = !!view?.install && OPEN.includes(view.install.phase);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => void load(), 3000);
    return () => clearInterval(timer);
  }, [open, load]);
  // On an agent's page the install is started here, once, for that agent; what the server says about it is shown as the error.
  const started = useRef(false);
  const [startError, setStartError] = useState<string | null>(null);
  useEffect(() => {
    if (!only || started.current) return;
    started.current = true;
    void (async () => {
      try {
        await orpc.skills.onAgents.install({ skillId, vmIds: [only], leaveOthers: true });
        await load();
      } catch (err) {
        setStartError(err instanceof Error && err.message && err.message.length < 300 ? err.message : "The update couldn’t be started. Try again in a moment.");
      }
    })();
  }, [only, skillId, load]);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) onOver?.();
    wasOpen.current = open;
  }, [open, onOver]);

  if (startError)
    return (
      <p className="text-[13px] text-block-fg" data-testid="skill-update-start-error">
        {startError}
      </p>
    );
  if (!view) return <p className="text-[13px] text-ink-2">{failed ? "Couldn’t load which agents have it. Reload the page." : "Loading your agents…"}</p>;
  // Only an install this agent is part of is shown on its page.
  const shown = only && view.install && !view.install.agents.some((a) => a.vmId === only) ? { ...view, install: null } : view;
  return (
    <SkillOnAgents
      compact={!!only}
      view={shown}
      actions={{
        onInstall: async (vmIds) => {
          await orpc.skills.onAgents.install({ skillId, vmIds });
          await load();
        },
        onCancel: async () => {
          const id = latest.current?.install?.id;
          if (id) await orpc.skills.onAgents.cancel({ applyId: id });
          await load();
        },
        onRemove: async (vmIds, evenIfChanged) => {
          const out = await orpc.skills.onAgents.remove({ skillId, vmIds, ...(evenIfChanged ? { evenIfChanged } : {}) });
          await load();
          return out;
        },
        onConfirmCode: async (code, onApplying) => {
          const install = latest.current?.install;
          if (!install) throw new CodeConfirmError("Nothing is waiting for a code any more.", true);
          const before = install.attemptsLeft;
          await orpc.skills.onAgents.confirm({ applyId: install.id, code });
          // The firewall checks the code; ask until it has answered.
          for (const started = Date.now(); Date.now() - started < 90_000; ) {
            await new Promise((resolve) => setTimeout(resolve, 1500));
            const next = (await load())?.install;
            if (!next || next.id !== install.id) throw new CodeConfirmError("This install has ended. Start it again.", true);
            if (next.phase === "installing" || next.phase === "done") {
              onApplying();
              return;
            }
            if (next.phase === "failed") throw new CodeConfirmError(next.error ?? "Not installed.", true);
            if (next.phase === "awaiting_code" && next.attemptsLeft !== before) throw new CodeConfirmError(`Wrong code. ${next.attemptsLeft ?? 0} ${next.attemptsLeft === 1 ? "try" : "tries"} left.`);
          }
          throw new CodeConfirmError("Your firewall didn’t respond in time. Enter the code again.");
        },
      }}
    />
  );
}
