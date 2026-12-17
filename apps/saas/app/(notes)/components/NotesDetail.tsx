"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Badge, Card, Sec } from "@/app/(dashboard)/components/console-ui";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import { cn } from "@/lib/utils";
import { SkillMarkdown } from "@/app/(skills)/components/SkillMarkdown";
import { sizeText } from "@/app/(skills)/lib/org-skills.schema";
import type { NotesDetail as Detail } from "../lib/org-notes.schema";

/**
 * One set of shared notes, read-only (docs/features/shared-notes.md): every file, which one is
 * always loaded, and the agents it was put on. Every member reads it. An owner or admin also gets
 * Edit, Delete and the list for new agents.
 */

const STATE: Record<Detail["onAgents"][number]["state"], string> = {
  asked: "Waiting for the agent",
  installed: "On the agent",
  kept: "Not put on the agent",
  failed: "Not put on the agent",
  removed: "Removed",
  deleted: "Not put on the agent: the set was deleted first",
  unsupported: "Not put on the agent: its software can’t take shared notes yet. Update the agent",
  "not-new": "Not put on the agent: it wasn’t new when its notes were sent",
};
const failed = (e: unknown) => (e instanceof Error && e.message && e.message.length < 200 ? e.message : "That didn’t work. Try again in a moment.");

export function NotesDetail({ set, canManage, onDelete, onSetDefault, onAgents }: { set: Detail; canManage: boolean; onDelete?: () => Promise<void>; onSetDefault?: (on: boolean) => Promise<void>; /** The card for agents that already run (`SkillOnAgents`). */ onAgents?: ReactNode }) {
  const [path, setPath] = useState(set.summary[0]?.path ?? "");
  const [source, setSource] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [forNew, setForNew] = useState(set.forNewAgents);
  const [defaultBusy, setDefaultBusy] = useState(false);
  const [defaultError, setDefaultError] = useState<string | null>(null);
  const meta = set.summary.find((f) => f.path === path) ?? set.summary[0];
  const file = set.files.find((f) => f.path === meta?.path);

  const remove = async () => {
    if (!onDelete) return;
    setBusy(true);
    setError(null);
    try {
      await onDelete();
    } catch (e) {
      setError(failed(e));
      setBusy(false);
    }
  };
  const setDefault = async (on: boolean) => {
    if (!onSetDefault) return;
    setDefaultBusy(true);
    setDefaultError(null);
    try {
      await onSetDefault(on);
      setForNew(on);
    } catch (e) {
      setDefaultError(failed(e));
    } finally {
      setDefaultBusy(false);
    }
  };

  return (
    <>
      <Link href="/dashboard/notes" className="mb-3 inline-flex items-center gap-1 text-[13px] text-ink-2 hover:text-ink">
        <ArrowLeft size={14} />
        Shared notes
      </Link>
      <PageHead
        title={set.title}
        sub={set.description ?? undefined}
        actions={
          canManage ? (
            <div className="flex flex-wrap gap-2">
              <Button asChild variant="outline" data-testid="notes-edit">
                <Link href={`/dashboard/notes/${set.id}/edit`}>Edit</Link>
              </Button>
              <Button variant="ghost" disabled={!onDelete} onClick={() => (setError(null), setDeleting(true))} data-testid="notes-delete">
                Delete
              </Button>
            </div>
          ) : null
        }
      />
      <div className="flex flex-wrap items-center gap-1.5" data-testid="notes-badges">
        {set.always ? <Badge>Has an always-loaded file (not used yet)</Badge> : null}
        {forNew ? <Badge tone="allow">For new agents</Badge> : null}
      </div>
      <p className="mt-3 text-[13px] text-ink-2 [overflow-wrap:anywhere]" data-testid="notes-meta">
        Named <code className="font-mono text-[12px] text-ink">{set.name}</code> on an agent · version {set.version}, saved <RelativeTime date={set.updatedAt} />
        {set.updatedBy ? ` by ${set.updatedBy}` : ""} · {set.summary.length} {set.summary.length === 1 ? "file" : "files"}, {sizeText(set.bytes)} · hash <code className="font-mono text-[12px] text-ink">{set.hash}</code>
      </p>
      {set.note ? (
        <p className="mt-1 text-[13px] text-ink-2 [overflow-wrap:anywhere]" data-testid="notes-version-note">
          What changed in this version: <span className="text-ink">{set.note}</span>
        </p>
      ) : null}
      <p className="mt-1 max-w-[78ch] text-[13px] text-ink-2">
        A saved version is never changed; editing saves the next one. The set is kept in ControlClaw’s database. Every agent that has it can repeat what is in it to whoever talks to that agent, so
        put nothing in it that should stay inside the organization. On an agent, the notes folder is protected from accidental edits, not from the agent itself. A set changed there is marked on that agent’s Skills
        tab, where you can put it back.
      </p>

      <Sec title="Agents" sub="Which agents your organization’s console put this set on.">
        <Card className="p-5">
          <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2" data-testid="notes-for-new-agents">
            <div className="min-w-0 text-[13px]">
              <div className="font-semibold text-ink">{forNew ? "Every new agent starts with these notes" : "New agents don’t start with these notes"}</div>
              <p className="mt-0.5 max-w-[70ch] text-ink-2">
                {forNew ? "Each agent created from now on gets them, at the version current then." : "Mark the set for new agents and every agent created from now on starts with it."} Agents
                already running aren’t changed. An agent needs software that can take shared notes; one that can’t starts without them, and this page says so.
              </p>
              {defaultError ? <p className="mt-1 text-block-fg">{defaultError}</p> : null}
            </div>
            {canManage ? (
              <Button variant="outline" disabled={defaultBusy || !onSetDefault} onClick={() => void setDefault(!forNew)} data-testid="notes-default-toggle">
                {forNew ? "Take off the list for new agents" : "Give to every new agent"}
              </Button>
            ) : null}
          </div>
          {onAgents ? <div className="mt-4 border-t border-line pt-4">{onAgents}</div> : null}
          <div className="mt-4 border-t border-line pt-4">
            {onAgents ? <div className="mb-2 text-[13px] font-semibold text-ink">What the console put on agents, and when</div> : null}
            {set.onAgents.length ? (
              <ul className="space-y-1.5 text-[13px]" data-testid="notes-agents">
                {set.onAgents.map((agent) => (
                  <li key={agent.vmId} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5" data-testid="notes-agent-row">
                    <Link href={`/dashboard/agents/${agent.vmId}`} className="min-w-0 font-medium text-ink [overflow-wrap:anywhere] hover:underline">
                      {agent.name}
                    </Link>
                    <span className="text-ink-2">
                      {STATE[agent.state]}
                      {agent.version && agent.state === "installed" ? ` · version ${agent.version}` : ""}
                      {" · "}
                      <RelativeTime date={agent.at} />
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-[13px] text-ink-2" data-testid="notes-agents-none">
                On no agent yet.
              </p>
            )}
          </div>
        </Card>
      </Sec>

      <Sec title="Files" sub="Every file of the set, as an agent gets it.">
        <Card className="p-5">
          {meta ? (
            <div className="grid gap-3 md:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]" data-testid="notes-files">
              <ul className="flex gap-1.5 overflow-x-auto md:block md:space-y-1 md:overflow-visible">
                {set.summary.map((f) => (
                  <li key={f.path} className="shrink-0">
                    <button
                      type="button"
                      onClick={() => setPath(f.path)}
                      aria-current={f.path === meta.path}
                      className={cn(
                        "w-full rounded-lg border px-2.5 py-1.5 text-left font-mono text-[12px] whitespace-nowrap md:whitespace-normal md:[overflow-wrap:anywhere]",
                        f.path === meta.path ? "border-brand bg-brand-soft text-ink" : "border-transparent text-ink-2 hover:bg-bg-2",
                      )}
                      data-testid="notes-file"
                    >
                      {f.path}
                      {f.always ? <span className="ml-1.5 font-sans text-[11px] text-ink-2">always loaded</span> : null}
                    </button>
                  </li>
                ))}
              </ul>
              <div className="min-w-0">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[12.5px] text-ink-2">
                  <span className="[overflow-wrap:anywhere]">
                    <span className="font-mono text-ink">{meta.path}</span> · {sizeText(meta.bytes)}
                    {meta.always ? " · marked as always loaded, which agents don’t use yet: it is found by the agent’s memory search like the others" : " · found by the agent’s memory search"}
                  </span>
                  <button type="button" className="text-brand-ink underline" onClick={() => setSource(!source)} data-testid="notes-file-toggle">
                    {source ? "Show it rendered" : "Show it as written"}
                  </button>
                </div>
                {source ? (
                  <pre className="max-h-[36rem] min-w-0 overflow-auto rounded-[10px] border border-line bg-bg-2 p-3 font-mono text-[12px] leading-[1.55] text-ink" data-testid="notes-file-text">
                    {file?.content ?? ""}
                  </pre>
                ) : (
                  <div className="max-h-[36rem] overflow-auto rounded-[10px] border border-line p-4">
                    <SkillMarkdown text={file?.content ?? ""} frontMatter={false} />
                  </div>
                )}
              </div>
            </div>
          ) : null}
        </Card>
      </Sec>

      <AlertDialog open={deleting} onOpenChange={(open) => !open && !busy && setDeleting(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="[overflow-wrap:anywhere]">Delete {set.title}?</AlertDialogTitle>
            <AlertDialogDescription>This removes the set from your organization’s shared notes, and new agents no longer start with it. An agent that already has it keeps its copy. You can use the name for a new set.</AlertDialogDescription>
          </AlertDialogHeader>
          {error ? <p className="text-[12.5px] text-block-fg">{error}</p> : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(e) => {
                e.preventDefault();
                void remove();
              }}
              data-testid="notes-delete-confirm"
            >
              Delete notes
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
