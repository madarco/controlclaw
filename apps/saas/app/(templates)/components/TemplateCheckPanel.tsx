"use client";

import { NativeSelect } from "@/components/ui/native-select";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Badge } from "@/app/(dashboard)/components/console-ui";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import { ConfirmCodeDialog, type CodeSubmit } from "@/app/(channels)/components/ChannelDialogs";
import { CodeConfirmError, type CodeDialogPhase } from "@/app/(channels)/lib/code-dialog";
import { orpc } from "@/lib/orpc.client";
import { useSelfHosted } from "@/lib/self-hosted-context";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";
import { STATE_WORDS, VERDICT_WORDS, type CheckAskView, type CheckCredential, type CheckResultView, type CheckUnavailable, type CheckVerdict, type TemplateCheckView } from "../lib/template-check.schema";

/**
 * Testing an agent after a template was applied, at the foot of its Template card
 * (docs/features/agent-templates.md, "Testing an agent"). After an apply the card asks "Test this
 * agent?"; a person starts it, picks the credential and model, and the first time types the
 * firewall's code. The result is a verdict and findings in the console's own words; the report
 * itself is read on the firewall.
 */

export type CheckActions = {
  onStart: (credentialId: string, model: string) => Promise<void>;
  onConfirmCode: CodeSubmit;
  onCancel: () => Promise<void>;
  onOpenReport: () => Promise<void>;
};

const selectClass = "h-10 w-full min-w-0 rounded-md border border-line bg-surface px-3 text-sm text-ink";
const NOT_BUSY = { busy: false, error: null, note: null };
const VERDICT_TONE: Record<CheckVerdict, "allow" | "ask" | "block"> = { works: "allow", "works-with-notes": "ask", "needs-attention": "block" };
const DOT: Record<"ok" | "note" | "problem", string> = { ok: "bg-allow-fg", note: "bg-ask-fg", problem: "bg-block-fg" };

/** The credentials a test can use. No included AI on a self-hosted console (docs/features/self-hosted.md). */
function CheckCredentials() {
  return <>{useSelfHosted() ? "an Anthropic key or an AI Gateway key" : "an Anthropic key, an AI Gateway key or your included AI tokens"}</>;
}

export const CHECK_UNAVAILABLE: Record<CheckUnavailable, React.ReactNode> = {
  "agent-old": "To test this agent, update it first: press Update under Software.",
  "firewall-old": (
    <>
      To test an agent, update your firewall first, on the{" "}
      <Link href="/dashboard/firewall" className="font-medium text-ink underline underline-offset-[3px]">
        Firewall page
      </Link>
      . The test runs there.
    </>
  ),
  "firewall-off": "Your firewall isn’t responding, and tests run on it.",
  "no-credential": (
    <>
      A test runs with Claude Code. It needs <CheckCredentials />. Add one under{" "}
      <Link href="/settings/model-providers" className="font-medium text-ink underline underline-offset-[3px]">
        Model providers
      </Link>
      . Codex and Pi can’t run tests: they need a shell of their own, and a test must run without one.
    </>
  ),
  "no-template": "This agent has no template applied, so there is nothing to test.",
  "not-running": "Start the agent to test it.",
};

/** What a test is, said before one is started. The same words for one agent and for a batch. */
export function CheckExplainer({ many }: { many?: number }) {
  return (
    <div className="space-y-2 text-left text-[13px] leading-[1.55] text-ink-2">
      <p>
        Claude Code runs on your firewall and asks {many ? `each of the ${many} agents` : "the agent"} a fixed list of read-only questions. They ask how the template’s steps went and whether
        they still hold. They also check the agent’s health, whether its model answers, and what is installed. It can’t change the agent, and it has no shell, files or network of its own.
      </p>
      <p>Your model provider receives what Claude Code reads. The report stays on your firewall. ControlClaw receives the result and which checks it covers.</p>
      <p>
        <span className="font-medium text-ink">Only Claude Code, with <CheckCredentials />.</span> Codex and Pi aren’t offered. Claude Code is the
        only coding agent ControlClaw can run without a shell. With a shell, what a test reads could be used to run commands on your firewall.
      </p>
      <p>The first test with each type of credential needs a confirmation code from your firewall. Later ones don’t.</p>
    </div>
  );
}

/** The credential and model pickers, shared by the agent's dialog and the batch's. */
export function CheckChoice({ credentials, value, onChange }: { credentials: CheckCredential[]; value: { credentialId: string; model: string }; onChange: (next: { credentialId: string; model: string }) => void }) {
  const credential = credentials.find((c) => c.id === value.credentialId) ?? credentials[0];
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="min-w-0 space-y-1.5 text-[13px] text-ink">
        Pay with
        <NativeSelect aria-label="Pay with" className={selectClass} value={credential?.id ?? ""} onChange={(e) => onChange({ credentialId: e.target.value, model: credentials.find((c) => c.id === e.target.value)?.models[0]?.id ?? "" })} data-testid="template-check-credential">
          {credentials.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </NativeSelect>
      </label>
      <label className="min-w-0 space-y-1.5 text-[13px] text-ink">
        Model
        <NativeSelect aria-label="Model" className={selectClass} value={value.model} onChange={(e) => onChange({ credentialId: credential?.id ?? "", model: e.target.value })} data-testid="template-check-model">
          {(credential?.models ?? []).map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </NativeSelect>
      </label>
    </div>
  );
}

/** The first credential and its smallest model: a test reads little, and a small model is enough. */
export function defaultCheckChoice(credentials: CheckCredential[]): { credentialId: string; model: string } {
  const first = credentials[0];
  const small = first?.models.find((m) => /haiku/i.test(m.id)) ?? first?.models[0];
  return { credentialId: first?.id ?? "", model: small?.id ?? "" };
}

export function CheckStartDialog({ open, title, many, note, credentials, busy, error, onStart, onClose }: { open: boolean; title: string; many?: number; /** Said under the explanation: how many are tested now, and the day’s limit. */ note?: string; credentials: CheckCredential[]; busy: boolean; error: string | null; onStart: (credentialId: string, model: string) => void; onClose: () => void }) {
  const [picked, setChoice] = useState(() => defaultCheckChoice(credentials));
  // A choice whose credential is no longer offered falls back to the first one.
  const choice = credentials.some((c) => c.id === picked.credentialId) ? picked : defaultCheckChoice(credentials);
  return (
    <AlertDialog open={open} onOpenChange={(next) => (!next && !busy ? onClose() : undefined)}>
      <AlertDialogContent data-testid="template-check-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">{title}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <CheckExplainer many={many} />
          </AlertDialogDescription>
        </AlertDialogHeader>
        {note ? (
          <p className="text-[13px] leading-[1.55] text-ink" data-testid="template-check-note">
            {note}
          </p>
        ) : null}
        <CheckChoice credentials={credentials} value={choice} onChange={setChoice} />
        {error ? <p className="text-[12.5px] text-block-fg">{error}</p> : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Not now</AlertDialogCancel>
          <Button onClick={() => onStart(choice.credentialId, choice.model)} disabled={busy || !choice.credentialId || !choice.model} data-testid="template-check-start">
            {busy ? <Loader2 className="size-4 animate-spin" /> : null}
            {many ? `Test ${many} agents` : "Test this agent"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function CheckResult({ last, canOpenReport, onOpenReport }: { last: CheckResultView; canOpenReport: boolean; onOpenReport?: () => void }) {
  const done = last.state === "done" && last.verdict;
  return (
    <div data-testid="template-check-result">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        {done ? (
          <Badge tone={VERDICT_TONE[last.verdict!]} dot data-testid="template-check-verdict">
            {VERDICT_WORDS[last.verdict!]}
          </Badge>
        ) : last.state === "queued" || last.state === "running" ? (
          <span className="inline-flex items-center gap-2 text-[13px] text-ink" data-testid="template-check-running">
            <Loader2 className="size-3.5 animate-spin text-ink-2" />
            {STATE_WORDS[last.state]}
          </span>
        ) : (
          <span className="text-[13px] text-ink" data-testid="template-check-state">
            {STATE_WORDS[last.state as Exclude<typeof last.state, "done">]}
            {last.state === "lost" ? ". It may have been replaced or restarted. Test the agent again." : ""}
          </span>
        )}
        {last.state !== "queued" && last.state !== "running" ? (
          <span className="text-[12.5px] text-ink-2">
            Tested <RelativeTime date={last.at} /> with <span className="[overflow-wrap:anywhere]">{last.model}</span>
          </span>
        ) : null}
      </div>
      {done && last.findings.length ? (
        <ul className="mt-2.5 space-y-1.5" data-testid="template-check-findings">
          {last.findings.map((f, i) => (
            <li key={i} className="flex items-start gap-2 text-[13px] text-ink [overflow-wrap:anywhere]">
              <span className={cn("mt-[7px] size-1.5 shrink-0 rounded-full", DOT[f.status])} aria-hidden />
              {f.text}
            </li>
          ))}
        </ul>
      ) : null}
      {last.noCode ? <p className="mt-2 text-[12.5px] text-ink-2">No confirmation code was sent: nobody is approved on a channel.</p> : null}
      {!last.reportKept && done ? (
        <p className="mt-2 text-[12.5px] text-ink-2" data-testid="template-check-report-gone">
          The full report is kept on your firewall for 7 days, and this one has expired. Test the agent again for a new report.
        </p>
      ) : null}
      {canOpenReport && last.reportKept && last.state !== "queued" && last.state !== "limit" && last.state !== "lost" ? (
        <p className="mt-2 text-[12.5px] text-ink-2">
          The full report stays on your firewall for 7 days.{" "}
          <button type="button" onClick={onOpenReport} disabled={!onOpenReport} className="font-medium text-ink underline underline-offset-[3px] disabled:opacity-60" data-testid="template-check-open-report">
            Read the report on your firewall
          </button>
        </p>
      ) : null}
    </div>
  );
}

/** The firewall's code dialog for a test, and what is said while the request is on its way or did not go through. */
export function CheckAsk({ ask, onConfirmCode, onCancel, codeDialogPhase, what }: { ask: CheckAskView | null; onConfirmCode?: CodeSubmit; onCancel?: () => void; codeDialogPhase?: CodeDialogPhase; what: string }) {
  if (!ask) return null;
  return (
    <>
      {ask.status === "queued" ? (
        <p className="inline-flex items-center gap-2 text-[13px] text-ink-2" data-testid="template-check-asking">
          <Loader2 className="size-3.5 animate-spin" />
          Asking your firewall to start the test…
        </p>
      ) : ask.status === "failed" ? (
        <div className="flex flex-wrap items-center gap-3" data-testid="template-check-failed">
          <p className="min-w-0 flex-1 text-[13px] text-ink [overflow-wrap:anywhere]">Not tested. {ask.error ?? "Your firewall couldn’t start the test."}</p>
          <Button size="sm" variant="outline" onClick={onCancel} disabled={!onCancel}>
            Close
          </Button>
        </div>
      ) : null}
      <ConfirmCodeDialog
        change={ask.status === "awaiting_code" ? { summary: ask.summary ?? what, sentVia: ask.sentVia, expiresAt: ask.expiresAt, attemptsLeft: ask.attemptsLeft } : null}
        state={NOT_BUSY}
        sender="Your firewall"
        onSubmit={onConfirmCode ?? (() => undefined)}
        onCancel={() => onCancel?.()}
        initialPhase={codeDialogPhase}
      />
    </>
  );
}

export function TemplateCheckPanel({ check, actions, agentName, className, codeDialogPhase, dialogOpen = false }: { check: TemplateCheckView | null; actions?: CheckActions; agentName?: string; className?: string; /** Demo pages only. */ codeDialogPhase?: CodeDialogPhase; /** Demo pages only: start with the dialog open. */ dialogOpen?: boolean }) {
  const [open, setOpen] = useState(dialogOpen);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!check || !check.hasTemplate) return null;
  const inFlight = check.ask?.status === "queued" || check.ask?.status === "awaiting_code" || check.last?.state === "queued" || check.last?.state === "running";
  // Nothing to say to someone who cannot start a test and has no result to read.
  if (!check.canStart && !check.last && !check.ask && !check.unavailable) return null;
  const start = async (credentialId: string, model: string) => {
    if (!actions) return;
    setBusy(true);
    setError(null);
    try {
      await actions.onStart(credentialId, model);
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : "Couldn’t start the test. Try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={cn("border-t border-line pt-4", className)} data-testid="template-check-panel">
      <h3 className="text-[13px] font-semibold text-ink">{check.suggest && !inFlight && check.canStart ? "Test this agent?" : "Test"}</h3>
      <div className="mt-2 space-y-3">
        {check.last ? <CheckResult last={check.last} canOpenReport={check.canOpenReport} onOpenReport={actions ? () => void actions.onOpenReport() : undefined} /> : null}
        <CheckAsk ask={check.ask} onConfirmCode={actions?.onConfirmCode} onCancel={actions ? () => void actions.onCancel() : undefined} codeDialogPhase={codeDialogPhase} what={`Test ${agentName ?? "this agent"}`} />
        {!inFlight && check.ask?.status !== "failed" ? (
          check.canStart ? (
            <div className="flex flex-wrap items-center gap-3">
              <Button size="sm" variant={check.suggest ? "default" : "outline"} onClick={() => setOpen(true)} disabled={!actions && !dialogOpen} data-testid="template-check-open">
                {check.last ? "Test again" : "Test this agent"}
              </Button>
              <span className="min-w-0 flex-1 text-[12.5px] text-ink-2">
                {check.suggest
                  ? check.last
                    ? "The template was applied since the last test."
                    : "Claude Code on your firewall checks that the agent works with its template. It only reads."
                  : "Runs on your firewall with Claude Code. It only reads."}
              </span>
            </div>
          ) : check.unavailable && check.unavailable !== "no-template" ? (
            <p className="max-w-[70ch] text-[13px] text-ink-2" data-testid="template-check-unavailable">
              {CHECK_UNAVAILABLE[check.unavailable]}
            </p>
          ) : null
        ) : null}
      </div>
      <CheckStartDialog open={open} title={`Test ${agentName ?? "this agent"}?`} credentials={check.credentials} busy={busy} error={error} onStart={(c, m) => void start(c, m)} onClose={() => setOpen(false)} />
    </div>
  );
}

/** What a fresh read means to a code that was just sent: still waiting, taken, or why not. */
export function checkCodeVerdict(ask: CheckAskView | null, attemptsBefore: number | null, waitedMs: number): "wait" | "started" | CodeConfirmError {
  if (!ask) return "started";
  if (ask.status === "failed") return new CodeConfirmError(ask.error ?? "Your firewall couldn’t start the test.", true);
  if (!ask.checking && attemptsBefore !== null && ask.attemptsLeft !== null && ask.attemptsLeft < attemptsBefore) return new CodeConfirmError(`Wrong code. ${ask.attemptsLeft} ${ask.attemptsLeft === 1 ? "try" : "tries"} left.`);
  if (waitedMs > 45_000) return new CodeConfirmError("Your firewall hasn’t answered yet. Wait a moment, then try the code again.");
  return "wait";
}

/** The panel on a live page: it reads the test's state for this agent, and asks again every five seconds while one is on its way. */
export function TemplateCheckSection({ vmId, agentName, appliedAt, className }: { vmId: string; agentName?: string; /** When the template was last applied: a new apply is a reason to read again. */ appliedAt?: string | null; className?: string }) {
  const [check, setCheck] = useState<TemplateCheckView | null>(null);
  const load = () => orpc.templates.check.forAgent({ vmId }).then(setCheck, () => undefined);
  useEffect(() => {
    void orpc.templates.check.forAgent({ vmId }).then(setCheck, () => undefined);
  }, [vmId, appliedAt]);
  const inFlight = check?.ask?.status === "queued" || check?.ask?.status === "awaiting_code" || check?.last?.state === "queued" || check?.last?.state === "running";
  useEffect(() => {
    if (!inFlight) return;
    const timer = setInterval(() => void orpc.templates.check.forAgent({ vmId }).then(setCheck, () => undefined), 5_000);
    return () => clearInterval(timer);
  }, [inFlight, vmId]);
  return (
    <TemplateCheckPanel
      check={check}
      agentName={agentName}
      className={className}
      actions={{
        onStart: async (credentialId, model) => setCheck(await orpc.templates.check.start({ vmId, credentialId, model })),
        onCancel: async () => {
          await orpc.templates.check.cancel({ vmId }).catch(() => undefined);
          await load();
        },
        onOpenReport: async () => void (await openInNewTab(() => orpc.templates.check.openReport({ vmId }), "Couldn’t open the report on your firewall. Try again.")),
        onConfirmCode: async (code, onApplying) => {
          const before = check?.ask?.attemptsLeft ?? null;
          await orpc.templates.check.confirmCode({ vmId, code });
          // The firewall checks the code; ask until it has answered.
          for (const started = Date.now(); ; ) {
            await new Promise((resolve) => setTimeout(resolve, 1500));
            const next = await orpc.templates.check.forAgent({ vmId });
            const verdict = checkCodeVerdict(next.ask, before, Date.now() - started);
            if (verdict === "wait") continue;
            if (verdict === "started") onApplying();
            setCheck(next);
            if (verdict === "started") return;
            throw verdict;
          }
        },
      }}
    />
  );
}
