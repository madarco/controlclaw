"use client";

import { useCallback, useRef, useState, type ReactNode } from "react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { promptTitle, unpairedPrompt, unrecoverablePrompt } from "../lib/disk-pairing";

/** Thrown by `run` when the person read the warning and chose not to go on. Callers show nothing for it. */
export class UnpairedCancelled extends Error {
  constructor() {
    super("Cancelled. Nothing was done.");
  }
}

/**
 * The warning, and the two ways out of it. `message` null draws nothing.
 * `typeName`: the stronger question, for an agent whose disk nothing could open afterwards. The
 * button works only once the agent's name was typed, and the server checks it again.
 */
export function UnpairedConfirmDialog({
  message,
  title,
  action = "Go on anyway",
  typeName,
  onConfirm,
  onCancel,
}: {
  message: string | null;
  /** In place of the usual heading: an agent that is locked already, or one that did not say (`promptTitle`). */
  title?: string | null;
  action?: string;
  typeName?: string | null;
  onConfirm: (typed?: string) => void;
  onCancel: () => void;
}) {
  const [typed, setTyped] = useState("");
  const strong = typeName != null;
  const close = () => {
    setTyped("");
    onCancel();
  };
  return (
    <AlertDialog open={message !== null} onOpenChange={(open) => !open && close()}>
      <AlertDialogContent data-testid={strong ? "unrecoverable-confirm" : "unpaired-confirm"}>
        <AlertDialogHeader>
          <AlertDialogTitle data-testid="unpaired-confirm-title">{title ?? (strong ? "Everything on this agent would be lost" : "This agent’s disk isn’t paired")}</AlertDialogTitle>
          <AlertDialogDescription data-testid="unpaired-confirm-text">{message}</AlertDialogDescription>
        </AlertDialogHeader>
        {strong ? (
          <div className="space-y-1.5">
            <label htmlFor="unrecoverable-name" className="text-[12.5px] text-ink-2">
              {typeName ? (
                <>
                  Type <span className="font-mono text-ink [overflow-wrap:anywhere]">{typeName}</span> to go on
                </>
              ) : (
                "Type the agent’s name to go on"
              )}
            </label>
            <Input id="unrecoverable-name" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} data-testid="unrecoverable-confirm-name" />
          </div>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel data-testid="unpaired-confirm-cancel">Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={strong && (typeName ? typed.trim() !== typeName : typed.trim() === "")}
            onClick={(e) => {
              e.preventDefault();
              const name = typed.trim();
              setTyped("");
              onConfirm(strong ? name : undefined);
            }}
            data-testid="unpaired-confirm-go"
          >
            {action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * For an action that restarts or powers off an agent's server (`../lib/disk-pairing.ts`). The
 * server refuses it once, with a warning, when the agent's disk is not known to be paired with the
 * firewall. `run` shows that warning and, when the person confirms, sends the action again with
 * the confirmation. When nothing could open the disk afterwards the server asks for more: the
 * agent's name, typed. Any other error is thrown as it came, the refusal of a new agent's first
 * minutes among them.
 *
 *   const unpaired = useUnpairedConfirm("Hard reboot anyway", vm.name);
 *   await unpaired.run((confirmUnpaired, confirmName) => orpc.vm.hardRebootVm({ id, confirmUnpaired, confirmName }));
 *   ... {unpaired.dialog}
 */
export function useUnpairedConfirm(action?: string, name?: string | null): { run: <T>(call: (confirmUnpaired: boolean, confirmName?: string) => Promise<T>) => Promise<T>; dialog: ReactNode } {
  const [ask, setAsk] = useState<{ message: string; strong: boolean; title: string | null } | null>(null);
  const answer = useRef<((go: { typed?: string } | null) => void) | null>(null);
  const settle = useCallback((go: { typed?: string } | null) => {
    setAsk(null);
    answer.current?.(go);
    answer.current = null;
  }, []);
  const run = useCallback(async <T,>(call: (confirmUnpaired: boolean, confirmName?: string) => Promise<T>): Promise<T> => {
    let confirmed = false;
    let typed: string | undefined;
    // At most two questions: the plain one, and the stronger one if the server then asks for it.
    for (let round = 0; ; round++) {
      try {
        return await call(confirmed, typed);
      } catch (error) {
        const strong = unrecoverablePrompt(error);
        const warning = strong ?? unpairedPrompt(error);
        if (!warning || round >= 2) throw error;
        const go = await new Promise<{ typed?: string } | null>((resolve) => {
          answer.current = resolve;
          setAsk({ message: warning, strong: strong !== null, title: promptTitle(error) });
        });
        if (!go) throw new UnpairedCancelled();
        confirmed = true;
        typed = go.typed ?? typed;
      }
    }
  }, []);
  return {
    run,
    dialog: <UnpairedConfirmDialog message={ask?.message ?? null} title={ask?.title} action={action} typeName={ask?.strong ? (name ?? "") : null} onConfirm={(typed) => settle({ typed })} onCancel={() => settle(null)} />,
  };
}
