"use client";

import { useEffect, useState } from "react";
import { CheckCircle2, ExternalLink, Loader2, ShieldCheck, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { LLM_CATALOG, type LlmChangeView, type LlmProviderCard } from "../lib/llm.schema";
import type { Busy } from "./useLlmChange";

/** Key entry and the ChatGPT login. Form state only; the panel owns the RPC calls. */

export function KeyDialog({
  card,
  replace,
  state,
  onClose,
  onSubmit,
}: {
  card: LlmProviderCard | null;
  replace: boolean;
  state: Busy;
  onClose: () => void;
  onSubmit: (input: { kind: "api_key" | "token"; secret: string; label?: string }) => void;
}) {
  const [secret, setSecret] = useState("");
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<"api_key" | "token">("api_key");
  const open = !!card;
  useEffect(() => {
    if (!open) {
      setSecret("");
      setLabel("");
      setKind("api_key");
    }
  }, [open]);
  const entry = card ? LLM_CATALOG.find((c) => c.id === card.provider) : null;
  const pattern = kind === "token" ? entry?.tokenPattern : entry?.keyPattern;
  const valid = secret.trim().length >= 8 && (!pattern || pattern.test(secret.trim()));
  return (
    <Dialog open={open} onOpenChange={(o) => !o && !state.busy && onClose()}>
      <DialogContent className="sm:max-w-[520px]" data-testid="llm-dialog-key">
        <DialogHeader>
          <DialogTitle>{replace ? `Replace the ${card?.name} key` : `Add ${card?.name}`}</DialogTitle>
          <DialogDescription>{replace ? "Once your firewall applies the new key, every agent stops using the old one." : card?.blurb}</DialogDescription>
        </DialogHeader>
        {card && card.kinds.length > 1 && (
          <div className="flex gap-2 text-[13px]">
            {card.kinds.filter((k): k is "api_key" | "token" => k !== "oauth").map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => setKind(k)}
                className={`rounded-full border px-3 py-1 ${kind === k ? "border-brand bg-brand-soft/40 text-ink" : "border-line text-ink-2"}`}
                data-testid={`llm-kind-${k}`}
              >
                {k === "token" ? "Claude subscription token" : "API key"}
              </button>
            ))}
          </div>
        )}
        {card?.keyHelp && <p className="text-[13.5px] text-ink-2">{card.keyHelp}</p>}
        {card?.keyUrl && (
          <a href={card.keyUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[13px] font-medium text-brand-ink underline">
            Get a key <ExternalLink className="h-3 w-3" />
          </a>
        )}
        <div className="grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="llm-secret">{kind === "token" ? "Setup token" : "API key"}</Label>
            <Input
              id="llm-secret"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder={kind === "token" ? "sk-ant-oat01-…" : (entry?.placeholderPrefix.startsWith("sk-") ? `${entry.placeholderPrefix.split("cc-")[0]}…` : "…")}
              autoComplete="off"
              spellCheck={false}
              type="password"
              data-testid="llm-secret"
            />
          </div>
          {!replace && (
            <div className="grid gap-1.5">
              <Label htmlFor="llm-label">Label (optional)</Label>
              <Input id="llm-label" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Team key" maxLength={80} />
            </div>
          )}
        </div>
        <KeyNote forAgents={card?.forAgents ?? true} />
        <StatusLine state={state} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={state.busy}>
            Cancel
          </Button>
          <Button onClick={() => onSubmit({ kind, secret: secret.trim(), label: label.trim() || undefined })} disabled={!valid || state.busy} data-testid="llm-key-submit">
            {state.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            {replace ? "Replace key" : "Add key"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function CodexLoginDialog({
  open,
  change,
  state,
  onStart,
  onClose,
}: {
  open: boolean;
  /** The change in flight, once started. */
  change: LlmChangeView | null;
  state: Busy;
  onStart: () => void;
  onClose: () => void;
}) {
  const login = change?.status === "awaiting_login" ? change.login : null;
  const waitingFirewall = change && change.status === "queued";
  return (
    <Dialog open={open} onOpenChange={(o) => !o && !state.busy && onClose()}>
      <DialogContent className="sm:max-w-[520px]" data-testid="llm-dialog-codex">
        <DialogHeader>
          <DialogTitle>Connect ChatGPT</DialogTitle>
          <DialogDescription>
            Your agents use your ChatGPT subscription through Codex. You sign in at OpenAI once; your firewall stores the login and refreshes
            it. Nothing is stored on the agents.
          </DialogDescription>
        </DialogHeader>
        {login ? (
          <div className="grid gap-3" data-testid="llm-codex-code">
            <ol className="list-decimal space-y-1.5 pl-5 text-[13.5px] text-ink-2">
              <li>
                Open{" "}
                <a href={login.verifyUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-brand-ink underline">
                  {login.verifyUrl.replace(/^https:\/\//, "")} <ExternalLink className="h-3 w-3" />
                </a>{" "}
                and sign in with the ChatGPT account the agents should use.
              </li>
              <li>Enter this code when OpenAI asks for it:</li>
            </ol>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <div className="rounded-xl border border-line bg-bg-2 px-6 py-3 font-mono text-2xl tracking-[0.2em] text-ink" data-testid="llm-codex-usercode">
                {login.userCode}
              </div>
              <CopyButton value={login.userCode.replace(/\s/g, "")} data-testid="llm-codex-usercode-copy" />
            </div>
            <div className="flex items-center justify-center gap-2 text-[13px] text-ink-2">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Waiting for you to approve at OpenAI…
            </div>
          </div>
        ) : waitingFirewall ? (
          <div className="flex items-center gap-2 text-[13.5px] text-ink-2">
            <Loader2 className="h-4 w-4 animate-spin" /> Signed in. Sending the login to your firewall…
          </div>
        ) : change?.status === "awaiting_code" ? (
          <div className="flex items-center gap-2 rounded-xl border border-allow-border bg-allow-soft px-3 py-2 text-[13.5px] text-allow-fg">
            <CheckCircle2 className="h-4 w-4" /> Signed in. Your firewall sent you a confirmation code.
          </div>
        ) : state.error ? (
          <div className="flex items-start gap-2 rounded-xl border border-block-border bg-block-soft px-3 py-2 text-[13.5px] text-block-fg">
            <XCircle className="mt-0.5 h-4 w-4 shrink-0" /> {state.error}
          </div>
        ) : (
          <p className="text-[13.5px] text-ink-2">
            You need a ChatGPT Plus, Pro, Team or Enterprise account. Your plan sets which models you get (such as GPT-5.6) and the usage
            limits.
          </p>
        )}
        <KeyNote />
        {!state.error && <StatusLine state={state} />}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={state.busy}>
            {login || waitingFirewall ? "Cancel" : "Close"}
          </Button>
          {!login && !waitingFirewall && change?.status !== "awaiting_code" && (
            <Button onClick={onStart} disabled={state.busy} data-testid="llm-codex-start">
              {state.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              {state.error ? "Try again" : "Sign in at OpenAI"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function KeyNote({ forAgents = true }: { forAgents?: boolean }) {
  return (
    <div className="flex gap-2 rounded-xl border border-line bg-bg-2 px-3 py-2 text-[12.5px] text-ink-2">
      <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span>
        {forAgents
          ? "Your firewall stores the secret encrypted. Agents get a placeholder, and the firewall replaces it with the real secret on requests to the provider."
          : "Your firewall stores the secret encrypted and uses it for its own model calls. Agents never get it."}{" "}
        ControlClaw’s database keeps only a hint.
      </span>
    </div>
  );
}

export function StatusLine({ state }: { state: Busy }) {
  if (state.error) {
    return (
      <div className="rounded-xl border border-block-border bg-block-soft px-3 py-2 text-[13px] text-block-fg" data-testid="llm-dialog-error">
        {state.error}
      </div>
    );
  }
  if (state.note) {
    return (
      <div className="flex items-center gap-2 text-[13px] text-ink-2" data-testid="llm-dialog-note">
        {state.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
        {state.note}
      </div>
    );
  }
  return null;
}
