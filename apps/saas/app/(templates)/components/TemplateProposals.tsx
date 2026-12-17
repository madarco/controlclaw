"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card, Sec } from "@/app/(dashboard)/components/console-ui";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import { cn } from "@/lib/utils";
import { shortHash } from "../lib/org-templates.schema";
import { diffLines, type ProposalDetail as Detail, type ProposalFile, type ProposalListItem } from "../lib/template-proposal.schema";

/**
 * Proposed updates to a template (docs/features/agent-templates.md, "Repairing a failed step"):
 * what a Doctor repair changed in a template's files on one agent, sent from the firewall by a
 * person. Shown for reading. Nothing on these components applies a proposal to anything.
 *
 * Every file name and every line of a file is drawn as text: the files were written on a box a
 * coding agent had root on. No markup is made from them, no link, no attribute.
 */

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The section on the Templates page. Nothing is drawn while there is no proposal. */
export function TemplateProposalsList({ items }: { items: ProposalListItem[] }) {
  if (!items.length) return null;
  return (
    <Sec title="Proposed updates" sub="Changes a Doctor repair made to a template’s files on one agent. To give other agents the change, copy it into a new template. Kept for 30 days." data-testid="template-proposals">
      <Card>
        <ul className="divide-y divide-line">
          {items.map((p) => (
            <li key={p.id} className="flex flex-wrap items-start gap-x-4 gap-y-2 px-5 py-4" data-testid="template-proposal-row">
              <div className="min-w-0 flex-1 basis-[16rem]">
                <Link href={`/dashboard/templates/proposals/${p.id}`} className="text-[14px] font-semibold text-ink [overflow-wrap:anywhere] hover:underline" data-testid="template-proposal-name">
                  {p.templateName}: a fix for the step {p.step}
                </Link>
                <p className="mt-1 text-[12.5px] text-ink-2 [overflow-wrap:anywhere]">
                  {plural(p.files, "file", "files")} changed on {p.agentName}
                  {p.outside ? " · some aren’t files of that step" : ""}
                  {" · sent "}
                  <RelativeTime date={p.createdAt} />
                  {p.sentBy ? ` by ${p.sentBy}` : ""}
                  {" · kept until "}
                  {new Date(p.expiresAt).toLocaleDateString(undefined, { day: "numeric", month: "long" })}
                </p>
              </div>
              <Button asChild size="sm" variant="outline">
                <Link href={`/dashboard/templates/proposals/${p.id}`}>Read the change</Link>
              </Button>
            </li>
          ))}
        </ul>
      </Card>
    </Sec>
  );
}

const LINE: Record<"same" | "del" | "add", string> = {
  same: "text-ink-2",
  del: "bg-block-soft text-block-fg",
  add: "bg-allow-soft text-allow-fg",
};
const MARK: Record<"same" | "del" | "add", string> = { same: " ", del: "-", add: "+" };

/** One changed file: the template's copy and the repair's, line by line. */
export function ProposalFileDiff({ file, open }: { file: ProposalFile; open?: boolean }) {
  const lines = useMemo(() => diffLines(file.before, file.after), [file.before, file.after]);
  const added = lines.filter((l) => l.kind === "add").length;
  const removed = lines.filter((l) => l.kind === "del").length;
  return (
    <details className="min-w-0 rounded-[10px] border border-line bg-surface" open={open} data-testid="template-proposal-file">
      <summary className="flex cursor-pointer flex-wrap items-baseline gap-x-3 gap-y-1 px-3.5 py-2.5">
        <span className="min-w-0 font-mono text-[12.5px] text-ink [overflow-wrap:anywhere]">{file.path}</span>
        {file.outside ? (
          <span className="rounded-full bg-ask-soft px-2 py-[1px] text-[11.5px] font-medium whitespace-nowrap text-ask-fg" data-testid="template-proposal-file-outside">
            Not a file of the repaired step
          </span>
        ) : null}
        <span className="text-[12px] text-ink-2">
          {file.before === null ? "new file" : "changed"}
          {file.executable ? " · can be run" : ""}
          {" · "}
          {file.steps.length ? `used by ${file.steps.length === 1 ? "the step" : "the steps"} ${file.steps.join(", ")}` : "no step names this file"}
          {" · "}
          {added} added, {removed} removed
        </span>
      </summary>
      {/* Wide lines scroll inside this box, never the page. */}
      <div className="max-h-[32rem] overflow-auto border-t border-line py-2 font-mono text-[12px] leading-[1.6]" data-testid="template-proposal-diff">
        <div className="w-max min-w-full">
          {lines.map((line, i) => (
            <div key={i} className={cn("px-3.5 whitespace-pre", LINE[line.kind])}>
              <span className="mr-2 inline-block w-[1ch] select-none">{MARK[line.kind]}</span>
              {line.text}
            </div>
          ))}
        </div>
      </div>
    </details>
  );
}

export function TemplateProposalDetail({ proposal, onDelete }: { proposal: Detail; onDelete?: () => Promise<void> }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <Link href="/dashboard/templates" className="mb-3 inline-flex items-center gap-1 text-[13px] text-ink-2 hover:text-ink">
        <ArrowLeft size={14} />
        Templates
      </Link>
      <PageHead
        title={`${proposal.templateName}: a fix for the step ${proposal.step}`}
        sub="A proposed update from a Doctor repair."
        actions={
          <div className="flex flex-wrap gap-2">
            {proposal.copyBlocked ? null : (
              <Button asChild variant="brand" data-testid="template-proposal-copy">
                <Link href={`/dashboard/templates/new?proposal=${proposal.id}`}>Copy to a new template with this change</Link>
              </Button>
            )}
            <Button variant="outline" onClick={() => (setError(null), setAsking(true))} disabled={!onDelete} data-testid="template-proposal-delete">
              Delete proposal
            </Button>
          </div>
        }
      />
      <p className="text-[13px] text-ink-2 [overflow-wrap:anywhere]" data-testid="template-proposal-meta">
        From a repair on{" "}
        {proposal.vmId ? (
          <Link href={`/dashboard/agents/${proposal.vmId}`} className="text-ink underline underline-offset-[3px]">
            {proposal.agentName}
          </Link>
        ) : (
          <span className="text-ink">{proposal.agentName}</span>
        )}
        {" · sent "}
        <RelativeTime date={proposal.createdAt} />
        {proposal.sentBy ? ` by ${proposal.sentBy}` : ""}
        {" · kept until "}
        {new Date(proposal.expiresAt).toLocaleDateString(undefined, { day: "numeric", month: "long" })}
        {" · template version "}
        <code className="font-mono text-[12px] text-ink" title={proposal.baseHash}>
          {shortHash(proposal.baseHash)}
        </code>
      </p>
      <p className="mt-1 max-w-[78ch] text-[13px] text-ink-2">
        A coding agent wrote these files while repairing the step on that agent, which uses them now. Nothing here changes the template or any other agent. To give other agents the
        change, copy it into a new template, check it, save it and apply that template.
      </p>
      {proposal.changes.some((f) => f.outside) ? (
        <p className="mt-3 max-w-[78ch] rounded-[10px] border border-ask-border bg-ask-soft px-3.5 py-2.5 text-[13px] text-ask-fg" data-testid="template-proposal-outside">
          This repair was confirmed for the step {proposal.step}. {plural(proposal.changes.filter((f) => f.outside).length, "changed file is", "changed files are")} not used by that step. Read{" "}
          {proposal.changes.filter((f) => f.outside).length === 1 ? "it" : "them"} carefully: a change there affects other steps, or wasn’t needed for the repair.
        </p>
      ) : null}
      {proposal.copyBlocked ? (
        <p className="mt-3 max-w-[78ch] rounded-[10px] border border-line bg-bg-2 px-3.5 py-2.5 text-[13px] text-ink" data-testid="template-proposal-copy-blocked">
          {proposal.copyBlocked}
        </p>
      ) : null}

      <Sec title="What changed" sub={`${plural(proposal.changes.length, "file", "files")}, compared with the template’s own. Lines the repair removed are marked -, lines it added +.`}>
        <div className="space-y-3">
          {proposal.changes.map((file) => (
            <ProposalFileDiff key={file.path} file={file} open={proposal.changes.length <= 3} />
          ))}
        </div>
      </Sec>

      <AlertDialog open={asking} onOpenChange={(open) => !open && !busy && setAsking(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this proposal?</AlertDialogTitle>
            <AlertDialogDescription>This deletes the changed files from ControlClaw. The agent keeps its repaired step, and your firewall keeps the repair’s transcript for 7 days.</AlertDialogDescription>
          </AlertDialogHeader>
          {error ? <p className="text-[12.5px] text-block-fg">{error}</p> : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(e) => {
                e.preventDefault();
                setBusy(true);
                setError(null);
                void onDelete?.().catch(() => {
                  setError("That didn’t work. Try again in a moment.");
                  setBusy(false);
                });
              }}
              data-testid="template-proposal-delete-confirm"
            >
              Delete proposal
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
