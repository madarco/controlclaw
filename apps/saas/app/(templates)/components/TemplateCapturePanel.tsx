"use client";

import Link from "next/link";
import { useState } from "react";
import { Loader2 } from "lucide-react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { CaptureView } from "../lib/template-capture.schema";

/**
 * Save as template, at the foot of an agent's Template card (docs/features/agent-templates.md), for
 * owners and admins. One press asks the agent to read its own setup; the answer is a draft that
 * opens in the template editor. Says, before anything is read, what is read and where it goes.
 */

export type CaptureActions = { onStart: (replace: boolean) => Promise<void>; onDiscard: () => Promise<void> };

const BLOCKED: Record<NonNullable<CaptureView["blocked"]>, string> = {
  "not-running": "Start the agent to save it as a template.",
  "old-software": "To save this agent as a template, update it first: press Update under Software.",
};

export function TemplateCapturePanel({ capture, vmId, agentName, actions, className }: { capture: CaptureView | null; vmId: string; agentName: string; actions?: CaptureActions; className?: string }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!capture) return null;
  const act = async (what: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await what();
      setAsking(false);
    } catch (e) {
      setError(e instanceof Error && e.message && e.message.length < 200 ? e.message : "That didn’t work. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  };
  const frame = cn("border-t border-line pt-4", className);

  if (capture.state === "asked")
    return (
      <div className={frame} data-testid="template-capture-panel" data-state="asked">
        <p className="flex items-start gap-2 text-[13px] text-ink-2">
          <Loader2 size={14} className="mt-[3px] shrink-0 animate-spin" />
          <span>Asked the agent to read its setup. The draft arrives within about a minute.</span>
        </p>
        <Button size="sm" variant="ghost" className="mt-2" onClick={() => void act(() => actions!.onDiscard())} disabled={busy || !actions} data-testid="template-capture-discard">
          Cancel
        </Button>
        {error ? <p className="mt-2 text-[12.5px] text-block-fg">{error}</p> : null}
      </div>
    );

  if (capture.state === "ready")
    return (
      <div className={frame} data-testid="template-capture-panel" data-state="ready">
        <p className="max-w-[70ch] text-[13px] text-ink">
          <span className="font-semibold">A draft template of this agent is ready.</span> <span className="text-ink-2">Read and edit it, then save it. It is kept for 1 hour.</span>
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button asChild size="sm" data-testid="template-capture-open">
            <Link href={`/dashboard/templates/new?capture=${encodeURIComponent(vmId)}`}>Open the draft</Link>
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void act(() => actions!.onDiscard())} disabled={busy || !actions} data-testid="template-capture-discard">
            Discard draft
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void act(() => actions!.onStart(true))} disabled={busy || !actions || !capture.can} data-testid="template-capture-again">
            Discard and read the setup again
          </Button>
        </div>
        {error ? <p className="mt-2 text-[12.5px] text-block-fg">{error}</p> : null}
      </div>
    );

  return (
    <div className={frame} data-testid="template-capture-panel" data-state={capture.state}>
      {capture.state === "failed" ? (
        capture.problems.length ? (
          <div className="mb-2 max-w-[70ch] text-[13px] text-ink-2" data-testid="template-capture-failed">
            <p>ControlClaw couldn’t make a template from what the agent sent. There is no draft, and nothing was kept:</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-5 [overflow-wrap:anywhere]">
              {capture.problems.map((line, i) => (
                <li key={i}>{line.replace(/^template: /, "")}</li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="mb-2 max-w-[70ch] text-[13px] text-ink-2" data-testid="template-capture-failed">
            The agent didn’t send a draft: it couldn’t read its setup or didn’t respond in time. Check that it’s running, then try again.
          </p>
        )
      ) : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button size="sm" variant="outline" onClick={() => setAsking(true)} disabled={!capture.can || !actions} data-testid="template-capture-start">
          Save as template
        </Button>
        {capture.blocked ? <span className="min-w-0 flex-1 text-[12.5px] text-ink-2">{BLOCKED[capture.blocked]}</span> : <span className="min-w-0 flex-1 text-[12.5px] text-ink-2">Makes a template from how this agent is set up now.</span>}
        {capture.state === "failed" && actions ? (
          <Button size="sm" variant="ghost" onClick={() => void act(() => actions.onDiscard())} disabled={busy}>
            Dismiss
          </Button>
        ) : null}
      </div>
      {error ? <p className="mt-2 text-[12.5px] text-block-fg">{error}</p> : null}

      <AlertDialog open={asking} onOpenChange={(open) => !open && !busy && setAsking(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="[overflow-wrap:anywhere]">Save {agentName} as a template?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-[13px] text-ink-2">
                <p>The agent reads, and sends to ControlClaw as a draft:</p>
                <ul className="list-disc space-y-0.5 pl-5">
                  <li>the text of SOUL.md, AGENTS.md and HEARTBEAT.md in its workspace;</li>
                  <li>the files of the skills in its workspace;</li>
                  <li>which plugins someone installed (their names, not their settings);</li>
                  <li>how it thinks and answers by default, its time limit, and the tools it is denied{capture.readsJobsAndServers ? ";" : "."}</li>
                  {capture.readsJobsAndServers ? (
                    <>
                      <li>its scheduled jobs that are a message to the agent: the name, the time and the message;</li>
                      <li>
                        its MCP servers: each one’s name and its address’s host or command name. Also the names of its options, headers and environment entries. The rest of an
                        address and every value stay on the agent; you write them in the draft.
                      </li>
                    </>
                  ) : null}
                </ul>
                <p>
                  ControlClaw adds this agent’s internet and security rules from its own data. It also adds the scripts and to-do list of the agent’s current template. Nothing else is taken from the
                  agent.
                </p>
                <p>
                  <span className="font-medium text-ink">That text is sent to ControlClaw</span>, where templates are stored. You read and edit the draft before anything is saved, and a draft
                  nobody saves is deleted after 1 hour.
                </p>
                <p>
                  Never read: what the agent remembers (MEMORY.md, the memory folder), what it knows about its person (USER.md), its identity (IDENTITY.md), its notes on local tools (TOOLS.md),
                  conversations, channel logins, keys, the settings of its plugins{capture.readsJobsAndServers ? ", the rest of an MCP server’s address, the value of any of its arguments, headers or environment entries, and a server’s OAuth sign-in" : ""}.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="rounded-[10px] border border-line bg-bg-2 px-3 py-2.5 text-[13px] text-ink-2" data-testid="template-capture-ai">
            <p>
              <span className="font-medium text-ink">Something ControlClaw can’t read?</span> A tool installed by hand, a plugin with settings, a skill outside the workspace. A coding agent on
              your firewall can read this agent with root access and write those steps. Your AI provider receives what it reads, and nothing is sent to ControlClaw until you send it.
            </p>
            {/* On a line of its own: a link in the middle of a sentence is easy to miss. A plain link: the Doctor tab is chosen by the address. */}
            <Button asChild size="sm" variant="outline" className="mt-2">
              <a href={`/dashboard/agents/${encodeURIComponent(vmId)}?capture=1#doctor`} data-testid="template-capture-ai-link">
                Also let an AI write the steps ControlClaw can’t read
              </a>
            </Button>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(e) => {
                e.preventDefault();
                void act(() => actions!.onStart(false));
              }}
              data-testid="template-capture-confirm"
            >
              Read the setup
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
