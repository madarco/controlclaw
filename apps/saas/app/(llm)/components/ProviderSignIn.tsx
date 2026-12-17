"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { orpc } from "@/lib/orpc.client";
import { closingCancels } from "@/app/(channels)/lib/firewall-change";
import { CredentialCheck } from "@controlclaw/console-ui/kit/CredentialCheck";
import type { LlmCheckLine } from "@controlclaw/console-ui/lib/llm-check";
import type { LlmCheckView, LlmCredentialView, LlmProviderCard } from "../lib/llm.schema";
import { CodexLoginDialog, KeyDialog } from "./LlmDialogs";
import { IDLE, type useLlmChange } from "./useLlmChange";

/**
 * Adding a key, replacing one, and signing in with ChatGPT again: the dialogs and their RPC calls,
 * shared by the AI models page and an agent's Model tab, so "Sign in again" is the same flow on both.
 * The page owns the change (`useLlmChange`) and its confirmation code dialog.
 */

type LlmChange = ReturnType<typeof useLlmChange>;
type SignInDialog = { kind: "key"; card: LlmProviderCard; replace: boolean } | { kind: "codex" } | null;

export function useProviderSignIn(change: LlmChange) {
  const { tracking, state, setState } = change;
  const [dialog, setDialog] = useState<SignInDialog>(null);

  // The code dialog takes over from the key dialog; the ChatGPT dialog stays until applied.
  useEffect(() => {
    if (tracking?.status === "awaiting_code") setDialog((d) => (d?.kind === "codex" ? d : null));
    if (!tracking && dialog?.kind === "codex" && !state.error) setDialog(null);
  }, [tracking?.status, tracking]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Open the provider's flow: the ChatGPT sign-in, or the key dialog (a replacement when it has one). */
  const open = useCallback(
    (card: LlmProviderCard) => {
      setState(IDLE);
      if (card.provider === "openai_codex") setDialog({ kind: "codex" });
      else setDialog({ kind: "key", card, replace: !!card.credential });
    },
    [setState],
  );

  const dialogs = (
    <>
      <KeyDialog
        card={dialog?.kind === "key" ? dialog.card : null}
        replace={dialog?.kind === "key" && dialog.replace}
        state={state}
        onClose={() => (closingCancels(tracking?.status) ? void change.cancel().then(() => setDialog(null)) : (setDialog(null), setState(IDLE)))}
        onSubmit={({ kind, secret, label }) => {
          if (dialog?.kind !== "key") return;
          const provider = dialog.card.provider as "openai" | "anthropic" | "google" | "openrouter";
          void change.start(() => orpc.llm.addCredential({ provider, kind, secret, label, replace: dialog.replace }), "Sending the key to your firewall…", { provider });
        }}
      />
      <CodexLoginDialog
        open={dialog?.kind === "codex"}
        change={tracking}
        state={state}
        onStart={() => void change.start(() => orpc.llm.startCodexLogin(), "Asking OpenAI for a login code…", { provider: "openai_codex" })}
        onClose={() => {
          if (closingCancels(tracking?.status)) void change.cancel();
          setDialog(null);
          setState(IDLE);
        }}
      />
    </>
  );

  return { open, dialogOpen: dialog !== null, dialogs };
}

const CHECK_POLL_MS = 2_500;

/**
 * One credential's live check (`llm.checkCredential`): start it, ask again with its command id until
 * the firewall has answered, and keep the line it came to. `onDone` runs after each check, so the
 * page can read the credential's state again (a ChatGPT sign-in the provider took again is a
 * provider again).
 */
export function useCredentialCheck(credential: Pick<LlmCredentialView, "id"> | null, onDone?: () => void) {
  const [line, setLine] = useState<LlmCheckLine | null>(null);
  const [checking, setChecking] = useState(false);
  const runId = useRef(0);
  const id = credential?.id ?? null;

  // A different credential (a key replaced, a slot moved) has its own check.
  useEffect(() => {
    runId.current += 1;
    setLine(null);
    setChecking(false);
  }, [id]);

  const check = useCallback(async () => {
    if (!id) return;
    const run = ++runId.current;
    setChecking(true);
    setLine(null);
    try {
      let view: LlmCheckView = await orpc.llm.checkCredential({ credentialId: id });
      while (view.state === "pending") {
        await new Promise((r) => setTimeout(r, CHECK_POLL_MS));
        if (run !== runId.current) return;
        view = await orpc.llm.checkCredential({ credentialId: id, commandId: view.commandId });
      }
      if (run !== runId.current) return;
      setLine(view.line);
      onDone?.();
    } catch (error) {
      if (run !== runId.current) return;
      console.error("llm.checkCredential failed", error);
      setLine({ result: "error", tone: "ask", text: (error as Error).message || "The check didn’t run. Try again." });
    } finally {
      if (run === runId.current) setChecking(false);
    }
  }, [id, onDone]);

  return { line, checking, check };
}

/** The Check button and its line for one credential: what both pages put under a provider. */
export function CredentialCheckRow({
  credential,
  disabled,
  onDone,
  className,
  "data-testid": testId,
}: {
  credential: LlmCredentialView;
  disabled?: boolean;
  onDone?: () => void;
  className?: string;
  "data-testid"?: string;
}) {
  const { line, checking, check } = useCredentialCheck(credential, onDone);
  return <CredentialCheck line={line} checking={checking} onCheck={() => void check()} disabled={disabled} className={className} data-testid={testId} />;
}

/** What a credential that stopped working is called, in a pill or a heading. */
export function stoppedWorkingTitle(credential: Pick<LlmCredentialView, "kind">, providerName: string): string {
  return credential.kind === "oauth" ? `${providerName} sign-in expired` : `${providerName} key stopped working`;
}

/** The button that fixes it: the same words as on the AI models page. */
export function fixLabel(credential: Pick<LlmCredentialView, "kind">): string {
  return credential.kind === "oauth" ? "Sign in again" : "Replace key";
}
