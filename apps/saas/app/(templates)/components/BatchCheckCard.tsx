"use client";

import { useState } from "react";
import { FlaskConical } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/app/(dashboard)/components/console-ui";
import type { CodeSubmit } from "@/app/(channels)/components/ChannelDialogs";
import type { CodeDialogPhase } from "@/app/(channels)/lib/code-dialog";
import { CHECK_DAILY, VERDICT_WORDS, type BatchCheckView, type CheckState, type CheckVerdict } from "../lib/template-check.schema";
import { CHECK_UNAVAILABLE, CheckAsk, CheckStartDialog } from "./TemplateCheckPanel";

/**
 * One question for a whole batch, on its page: "Test these agents?" (docs/features/agent-templates.md,
 * "Testing an agent"). One press, one code the first time, and each agent's own result on its row
 * and on its page. Owners and admins only.
 */

export type BatchCheckActions = { onStart: (credentialId: string, model: string) => Promise<void>; onConfirmCode: CodeSubmit; onCancel: () => Promise<void> };

/** What a row of the batch says about its agent's test, or nothing. */
export function batchCheckBadge(state: CheckState | "none" | "asking" | "left" | "lost", verdict: CheckVerdict | null): { tone: "neutral" | "brand" | "allow" | "ask" | "block"; label: string } | null {
  switch (state) {
    case "none":
      return null;
    case "asking":
    case "queued":
      return { tone: "neutral", label: "Test waiting" };
    case "running":
      return { tone: "brand", label: "Testing" };
    case "done":
      return verdict ? { tone: verdict === "works" ? "allow" : verdict === "works-with-notes" ? "ask" : "block", label: `Test: ${VERDICT_WORDS[verdict].toLowerCase()}` } : null;
    case "limit":
      return { tone: "ask", label: "Not tested: today’s limit" };
    case "left":
      return { tone: "ask", label: "Not tested" };
    default:
      return { tone: "ask", label: "Test didn’t finish" };
  }
}

export function BatchCheckCard({ view, actions, codeDialogPhase, dialogOpen = false }: { view: BatchCheckView | null; actions?: BatchCheckActions; /** Demo pages only. */ codeDialogPhase?: CodeDialogPhase; dialogOpen?: boolean }) {
  const [open, setOpen] = useState(dialogOpen);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!view) return null;
  const tested = view.agents.filter((a) => a.state !== "none" && a.state !== "asking" && a.state !== "left").length;
  const left = view.agents.filter((a) => a.state === "left");
  const later = view.ready - view.now;
  // How many this press tests, and the day's limit: said before the press, not found out after.
  const note = `${later > 0 ? `This tests ${view.now} of the ${view.ready} agents: your firewall accepts ${view.now} per request. Press again afterwards for the other ${later}. ` : ""}Your firewall runs at most ${CHECK_DAILY} tests a day for your organization, one after another.`;
  const moving = view.agents.filter((a) => a.state === "asking" || a.state === "queued" || a.state === "running").length;
  // Nothing to offer and nothing to tell: a batch still being created, or one whose agents have no template.
  if (!view.ready && !tested && !view.ask && !left.length) return null;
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
    <Card className="px-4 py-[14px]" data-testid="batch-check">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <FlaskConical className="h-4 w-4 shrink-0 text-ink-2" aria-hidden />
        <div className="min-w-0 flex-1 basis-[16rem]">
          <div className="text-[13.5px] font-semibold text-ink">{view.ready && !moving ? (tested ? "Test the rest?" : "Test these agents?") : moving ? "Testing the agents" : "The agents were tested"}</div>
          <p className="mt-1 text-[12.5px] text-ink-2" data-testid="batch-check-summary">
            {moving
              ? `${moving} ${moving === 1 ? "test is" : "tests are"} waiting or running. They run one at a time on your firewall. You can leave this page.`
              : view.ready
                ? `${view.ready} ${view.ready === 1 ? "agent has" : "agents have"} the template applied and ${view.ready === 1 ? "hasn’t" : "haven’t"} been tested since. Claude Code on your firewall checks that each one works. It only reads.`
                : "Each agent’s result is on its row. Open the agent’s page for its full report on your firewall."}
          </p>
          {left.length ? (
            <ul className="mt-1.5 space-y-1 text-[12.5px] text-ink" data-testid="batch-check-left">
              {left.map((a) => (
                <li key={a.vmId} className="[overflow-wrap:anywhere]">
                  Not tested. {a.reason}
                </li>
              ))}
            </ul>
          ) : null}
          {view.unavailable ? (
            <p className="mt-1.5 max-w-[70ch] text-[12.5px] text-ink" data-testid="batch-check-unavailable">
              {CHECK_UNAVAILABLE[view.unavailable]}
            </p>
          ) : null}
        </div>
        {view.canStart && !view.ask && !moving ? (
          <Button type="button" onClick={() => setOpen(true)} disabled={!actions && !dialogOpen} data-testid="batch-check-open">
            {view.ready === 1 ? "Test this agent" : later > 0 ? `Test ${view.now} of ${view.ready} agents` : `Test these ${view.ready} agents`}
          </Button>
        ) : null}
      </div>
      {view.ask ? (
        <div className="mt-3">
          <CheckAsk ask={view.ask} onConfirmCode={actions?.onConfirmCode} onCancel={actions ? () => void actions.onCancel() : undefined} codeDialogPhase={codeDialogPhase} what="Test the agents of this batch" />
        </div>
      ) : null}
      <CheckStartDialog open={open} title={view.ready === 1 ? "Test this agent?" : later > 0 ? `Test ${view.now} of these ${view.ready} agents?` : `Test these ${view.ready} agents?`} many={view.now > 1 ? view.now : undefined} note={view.ready > 1 ? note : undefined} credentials={view.credentials} busy={busy} error={error} onStart={(c, m) => void start(c, m)} onClose={() => setOpen(false)} />
    </Card>
  );
}
