"use client";

import Link from "next/link";
import { useState } from "react";
import { Loader2 } from "lucide-react";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import type { SkillCaptureView } from "../lib/skill-capture.schema";

/**
 * Saving a skill an agent wrote into the organization's skills, on that agent's Skills tab
 * (docs/features/skills.md), for owners and admins. The dialog says, before anything is read, which
 * files come to ControlClaw and what is never read; the panel then says where the request is: the
 * agent is reading, a draft waits to be opened, or there is none and why.
 */
export type SkillCaptureActions = { onStart: (name: string, replace: boolean) => Promise<void>; onDiscard: () => Promise<void> };

const BLOCKED: Record<NonNullable<SkillCaptureView["blocked"]>, string> = {
  "not-running": "The agent must be running to send a skill it wrote.",
  "old-software": "To save a skill this agent wrote, update the agent first: press Update under Software.",
};
const failed = (e: unknown) => (e instanceof Error && e.message && e.message.length < 200 ? e.message : "That didn’t work. Try again in a moment.");

export function SkillCapturePanel({ capture, vmId, asking, onAskingChange, actions }: { capture: SkillCaptureView | null | undefined; vmId: string; /** The skill the dialog is open for. */ asking: string | null; onAskingChange: (name: string | null) => void; actions?: SkillCaptureActions }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!capture) return null;
  const act = async (what: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await what();
      onAskingChange(null);
    } catch (e) {
      setError(failed(e));
    } finally {
      setBusy(false);
    }
  };
  const name = capture.name ?? "";
  const replace = capture.state === "ready";
  return (
    <>
      {capture.state === "asked" ? (
        <div className="mt-3 rounded-[10px] border border-line bg-bg-2 px-4 py-3 text-[13px]" data-testid="skill-capture-panel" data-state="asked">
          <p className="flex items-start gap-2 text-ink-2">
            <Loader2 size={14} className="mt-[3px] shrink-0 animate-spin" />
            <span className="[overflow-wrap:anywhere]">
              Asked the agent for its skill <span className="font-mono text-[12.5px] text-ink">{name}</span>. The draft arrives within about a minute.
            </span>
          </p>
          <Button size="sm" variant="ghost" className="mt-2" onClick={() => void act(() => actions!.onDiscard())} disabled={busy || !actions} data-testid="skill-capture-cancel">
            Cancel
          </Button>
        </div>
      ) : null}
      {capture.state === "ready" ? (
        <div className="mt-3 rounded-[10px] border border-line bg-bg-2 px-4 py-3 text-[13px]" data-testid="skill-capture-panel" data-state="ready">
          <p className="max-w-[70ch] text-ink [overflow-wrap:anywhere]">
            <span className="font-semibold">
              A draft of <span className="font-mono text-[12.5px]">{name}</span> from this agent is ready.
            </span>{" "}
            <span className="text-ink-2">Read it and save it. It is kept for 1 hour, and nothing is added to your organization’s skills until you save it.</span>
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button asChild size="sm" data-testid="skill-capture-open">
              <Link href={`/dashboard/skills/new?fromAgent=${encodeURIComponent(vmId)}`}>Open the draft</Link>
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void act(() => actions!.onDiscard())} disabled={busy || !actions} data-testid="skill-capture-discard">
              Discard draft
            </Button>
          </div>
        </div>
      ) : null}
      {capture.state === "failed" ? (
        <div className="mt-3 rounded-[10px] border border-line bg-bg-2 px-4 py-3 text-[13px] text-ink-2" data-testid="skill-capture-panel" data-state="failed">
          {capture.problems.length ? (
            <>
              <p className="[overflow-wrap:anywhere]">
                There is no draft of <span className="font-mono text-[12.5px] text-ink">{name}</span>, and none of it was kept:
              </p>
              <ul className="mt-1 list-disc space-y-0.5 pl-5 [overflow-wrap:anywhere]">
                {capture.problems.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            </>
          ) : (
            <p className="[overflow-wrap:anywhere]">
              The agent didn’t send <span className="font-mono text-[12.5px] text-ink">{name}</span>: it couldn’t read the skill or didn’t respond in time. Check that it’s running, then ask again.
            </p>
          )}
          <Button size="sm" variant="ghost" className="mt-2" onClick={() => void act(() => actions!.onDiscard())} disabled={busy || !actions} data-testid="skill-capture-dismiss">
            Dismiss
          </Button>
        </div>
      ) : null}
      {capture.blocked && capture.state === "none" ? (
        <p className="mt-2 text-[12.5px] text-ink-2" data-testid="skill-capture-blocked">
          {BLOCKED[capture.blocked]}
        </p>
      ) : null}
      {error && !asking ? <p className="mt-2 text-[12.5px] text-block-fg">{error}</p> : null}

      <AlertDialog open={!!asking} onOpenChange={(open) => !open && !busy && onAskingChange(null)}>
        <AlertDialogContent data-testid="skill-capture-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle className="[overflow-wrap:anywhere]">Save {asking} to your organization’s skills?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-[13px] text-ink-2">
                <p>The agent reads, and sends to ControlClaw as a draft:</p>
                <ul className="list-disc space-y-0.5 pl-5">
                  <li className="[overflow-wrap:anywhere]">
                    the files of the skill <span className="font-mono text-[12.5px] text-ink">{asking}</span> in its workspace, and of no other skill.
                  </li>
                </ul>
                <p>
                  Never read: the agent’s memory, what it knows about its person, its instructions, settings and credentials, or any other file. Links aren’t followed. A file that isn’t text, or that looks like it contains a
                  secret, is left out and listed by name.
                </p>
                <p>
                  The draft is kept for 1 hour for you to read in the editor, marked as coming from the agent. Nothing is added to your organization’s skills until you press Save there. Nothing changes on the agent.
                  {replace ? " This replaces the draft that is waiting now." : ""}
                </p>
                {error ? <p className="text-block-fg">{error}</p> : null}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <Button onClick={() => asking && void act(() => actions!.onStart(asking, replace))} disabled={busy || !actions || !capture.can} data-testid="skill-capture-confirm">
              {busy ? <Loader2 size={14} className="animate-spin" /> : null}
              Ask the agent
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
