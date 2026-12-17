"use client";

import Link from "next/link";
import { NotebookText, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge, Card, EmptyState } from "@/app/(dashboard)/components/console-ui";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import { sizeText } from "@/app/(skills)/lib/org-skills.schema";
import { NOTES_SETS, type NotesListItem } from "../lib/org-notes.schema";

/**
 * The Shared notes page (docs/features/shared-notes.md): the organization's sets of notes. Every
 * member reads it; `canManage` shows the button that adds one.
 */

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function NotesList({ sets, canManage }: { sets: NotesListItem[]; canManage: boolean }) {
  const full = sets.length >= NOTES_SETS;
  return (
    <>
      <PageHead
        title="Shared notes"
        sub="What every agent should know: products and prices, who is who, house rules. People write it once; agents search it and do not change it."
        actions={
          canManage && !full ? (
            <Button asChild variant="brand" className="h-[38px] gap-[7px] rounded-[10px] px-[15px]" data-testid="notes-new">
              <Link href="/dashboard/notes/new">
                <Plus className="h-[15px] w-[15px]" />
                New notes
              </Link>
            </Button>
          ) : null
        }
      />
      <p className="mb-4 max-w-[78ch] text-[13px] text-ink-2" data-testid="notes-note">
        A set is a folder of Markdown files, kept in ControlClaw’s database. An agent finds them with its memory search, so a large set costs nothing per message. On an agent, the notes folder is protected from accidental edits, not from the agent itself. A set changed there is marked on that agent’s Skills tab, where you can put it back.
        {full ? ` You have ${NOTES_SETS} sets, the most an organization can keep. Delete one to add another.` : ""}
      </p>
      {sets.length === 0 ? (
        <Card>
          <EmptyState icon={NotebookText} title="No shared notes yet" data-testid="notes-empty">
            {canManage ? "Write a set in the editor, or upload a Markdown file or a zip of them." : "An owner or admin of your organization can write or upload a set."}
          </EmptyState>
        </Card>
      ) : (
        <ul className="grid gap-3 md:grid-cols-2" data-testid="notes-list">
          {sets.map((set) => (
            <li key={set.id} data-testid="notes-card">
              <Link href={`/dashboard/notes/${set.id}`} className="block h-full rounded-[14px] border border-line bg-surface p-4 hover:border-brand focus-visible:border-brand focus-visible:outline-none">
                <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
                  <div className="min-w-0">
                    <div className="text-[14px] font-semibold text-ink [overflow-wrap:anywhere]" data-testid="notes-card-title">
                      {set.title}
                    </div>
                    <div className="font-mono text-[12px] text-ink-2 [overflow-wrap:anywhere]">{set.name}</div>
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-1.5">
                    {set.hasAlways ? <Badge>Has an always-loaded file (not used yet)</Badge> : null}
                    {set.forNewAgents ? <Badge tone="allow">For new agents</Badge> : null}
                  </div>
                </div>
                <p className="mt-2 line-clamp-3 text-[13px] text-ink-2 [overflow-wrap:anywhere]">{set.description ?? "No description."}</p>
                <p className="mt-3 text-[12.5px] text-ink-2">
                  {plural(set.fileCount, "file", "files")}, {sizeText(set.bytes)} · version {set.version} · {set.agents ? `on ${plural(set.agents, "agent", "agents")}` : "on no agent"} · saved <RelativeTime date={set.updatedAt} />
                  {set.updatedBy ? ` by ${set.updatedBy}` : ""}
                </p>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
