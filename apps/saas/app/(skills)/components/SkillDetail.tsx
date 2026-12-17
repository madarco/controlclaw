"use client";

import Link from "next/link";
import { useState } from "react";
import { ArrowLeft } from "lucide-react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Badge, Card, Sec } from "@/app/(dashboard)/components/console-ui";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import { IMPORTED_WORDS, sizeText, sourceUrl, sourceWords, type SkillDetail as Detail } from "../lib/org-skills.schema";
import { SkillFiles } from "./SkillFiles";
import { SkillSetup } from "./SkillSetup";

/**
 * One skill, read-only (docs/features/skills.md): what it is for, every file of it, and its setup.
 * Every member reads it. An owner or admin also gets Edit and Delete for one of the organization's,
 * and Copy for one of ControlClaw's.
 */
const STATE: Record<Detail["onAgents"][number]["state"], string> = {
  asked: "Waiting for the agent",
  installed: "Installed",
  kept: "Not installed: the agent already has a skill with this name, which was kept as it is",
  failed: "Not installed",
  removed: "Removed",
  deleted: "Not installed: the skill was deleted first",
  unsupported: "Not installed: the agent’s software can’t start with skills. Update the agent",
  "not-new": "Not installed: the agent wasn’t new when its skills were sent",
};

export function SkillDetail({ skill, canManage, onDelete, onSetDefault, onAgents }: { skill: Detail; canManage: boolean; onDelete?: () => Promise<void>; onSetDefault?: (on: boolean) => Promise<void>; /** The skill on agents that already run: who has it, Install and Remove (`SkillOnAgents`). */ onAgents?: React.ReactNode }) {
  const [forNew, setForNew] = useState(skill.forNewAgents);
  const [defaultBusy, setDefaultBusy] = useState(false);
  const [defaultError, setDefaultError] = useState<string | null>(null);
  const setDefault = async (on: boolean) => {
    if (!onSetDefault) return;
    setDefaultBusy(true);
    setDefaultError(null);
    try {
      await onSetDefault(on);
      setForNew(on);
    } catch (e) {
      setDefaultError(e instanceof Error && e.message && e.message.length < 200 ? e.message : "That didn’t work. Try again in a moment.");
    } finally {
      setDefaultBusy(false);
    }
  };
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ours = skill.source === "controlclaw";
  const from = skill.importedFrom ?? skill.importedEarlier?.source ?? null;
  const runnable = skill.summary.filter((f) => f.is === "runnable");

  const remove = async () => {
    if (!onDelete) return;
    setBusy(true);
    setError(null);
    try {
      await onDelete();
    } catch (e) {
      setError(e instanceof Error && e.message && e.message.length < 200 ? e.message : "That didn’t work. Try again in a moment.");
      setBusy(false);
    }
  };

  return (
    <>
      <Link href={`/dashboard/skills${ours ? "" : "#organization"}`} className="mb-3 inline-flex items-center gap-1 text-[13px] text-ink-2 hover:text-ink">
        <ArrowLeft size={14} />
        Skills
      </Link>
      <PageHead
        title={skill.title}
        sub={skill.description ?? undefined}
        actions={
          canManage ? (
            <div className="flex flex-wrap gap-2">
              {ours ? (
                <Button asChild variant="outline" data-testid="skill-copy">
                  <Link href={`/dashboard/skills/new?copy=${skill.name}`}>Copy to your organization</Link>
                </Button>
              ) : (
                <>
                  <Button asChild variant="outline" data-testid="skill-edit">
                    <Link href={`/dashboard/skills/${skill.id}/edit`}>Edit</Link>
                  </Button>
                  <Button variant="ghost" disabled={!onDelete} onClick={() => (setError(null), setDeleting(true))} data-testid="skill-delete">
                    Delete
                  </Button>
                </>
              )}
            </div>
          ) : null
        }
      />
      <div className="flex flex-wrap items-center gap-1.5" data-testid="skill-badges">
        <Badge tone={ours ? "brand" : "neutral"}>{ours ? "From ControlClaw" : "From your organization"}</Badge>
        {skill.everyAgent ? <Badge tone="brand">On every agent</Badge> : null}
        {skill.category ? <Badge>{skill.category}</Badge> : null}
        {forNew ? <Badge tone="allow">For new agents</Badge> : null}
        {skill.imported ? <Badge tone="ask">Imported</Badge> : null}
        {skill.fromAgent ? (
          <Badge tone="ask" data-testid="skill-from-agent">
            Written by the agent {skill.fromAgent}
          </Badge>
        ) : null}
      </div>
      <p className="mt-3 text-[13px] text-ink-2 [overflow-wrap:anywhere]" data-testid="skill-meta">
        Named <code className="font-mono text-[12px] text-ink">{skill.name}</code> on an agent
        {skill.version ? ` · version ${skill.version}` : ""}
        {skill.updatedAt ? (
          <>
            {", saved "}
            <RelativeTime date={skill.updatedAt} />
            {skill.updatedBy ? ` by ${skill.updatedBy}` : ""}
          </>
        ) : null}
        {" · "}
        {skill.summary.length} {skill.summary.length === 1 ? "file" : "files"}, {sizeText(skill.bytes)} · hash <code className="font-mono text-[12px] text-ink">{skill.hash}</code>
      </p>
      {skill.imported ? (
        <p className="mt-2 max-w-[78ch] rounded-[10px] border border-ask bg-ask-soft p-3 text-[13px] text-ink [overflow-wrap:anywhere]" data-testid="skill-imported">
          <span className="font-semibold">{IMPORTED_WORDS}.</span>{" "}
          {from ? (
            <>
              {skill.importedFrom ? "This version was copied from " : `Version ${skill.importedEarlier!.version} was copied from `}
              <a href={sourceUrl(from)} target="_blank" rel="noreferrer noopener" className="underline underline-offset-[3px]">
                {sourceWords(from)}
              </a>
              {from.fetchedBy ? ` by ${from.fetchedBy}` : ""} on {new Date(from.fetchedAt).toISOString().slice(0, 10)}
              {skill.importedFrom ? "." : ", and it was edited here since."} Licence: {from.licence ?? "the source states none"}.
              {from.kind === "clawhub" ? ` ClawHub’s scan at the time: ${from.scan.status ?? "no result"}.` : ""} It doesn’t update from the source. To get a newer version, import again.
            </>
          ) : (
            "An earlier version of it was copied from outside your organization."
          )}
        </p>
      ) : null}
      {skill.note ? (
        <p className="mt-1 text-[13px] text-ink-2 [overflow-wrap:anywhere]" data-testid="skill-note">
          What changed in this version: <span className="text-ink">{skill.note}</span>
        </p>
      ) : null}
      <p className="mt-1 max-w-[78ch] text-[13px] text-ink-2">
        {ours
          ? "This skill comes with every agent and updates when the agent does. You can switch it off on an agent’s Skills tab, but not remove it."
          : "A saved version never changes, so this hash always identifies these files. Editing saves the next version. The skill is stored in ControlClaw’s database."}
      </p>
      {runnable.length ? (
        <p className="mt-3 max-w-[78ch] rounded-[10px] border border-ask bg-ask-soft p-3 text-[13px] text-ink" data-testid="skill-runnable-note">
          {runnable.length === 1 ? "One file of this skill can be run" : `${runnable.length} files of this skill can be run`} by the agent, as the agent’s own user:{" "}
          <span className="font-mono text-[12px] [overflow-wrap:anywhere]">{runnable.map((f) => f.path).join(", ")}</span>. The instructions can also tell the agent to run any other file. Read them below.
        </p>
      ) : null}

      {ours ? null : (
        <Sec title="Agents" sub="Where your organization’s console installed this skill.">
          <Card className="p-5">
            <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2" data-testid="skill-for-new-agents">
              <div className="min-w-0 text-[13px]">
                <div className="font-semibold text-ink">{forNew ? "Every new agent starts with this skill" : "New agents don’t start with this skill"}</div>
                <p className="mt-0.5 max-w-[70ch] text-ink-2">
                  {forNew
                    ? "Every agent created from now on gets the version current at that time. Running agents are unchanged."
                    : "Mark it for new agents and every agent created from now on starts with it. Running agents are unchanged."}
                  {skill.setup?.steps.length ? " Creating the agent is also the confirmation for the ControlClaw settings this skill sets." : ""}
                </p>
                {defaultError ? <p className="mt-1 text-block-fg">{defaultError}</p> : null}
              </div>
              {canManage ? (
                <Button variant="outline" disabled={defaultBusy || !onSetDefault} onClick={() => void setDefault(!forNew)} data-testid="skill-default-toggle">
                  {forNew ? "Stop installing on new agents" : "Install on every new agent"}
                </Button>
              ) : null}
            </div>
            {onAgents ? <div className="mt-4 border-t border-line pt-4">{onAgents}</div> : null}
            <div className="mt-4 border-t border-line pt-4">
              <div className="mb-2 text-[13px] font-semibold text-ink">What the console installed, and when</div>
              {skill.onAgents.length ? (
                <ul className="space-y-1.5 text-[13px]" data-testid="skill-agents">
                  {skill.onAgents.map((agent) => (
                    <li key={agent.vmId} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5" data-testid="skill-agent-row">
                      <Link href={`/dashboard/agents/${agent.vmId}#skills`} className="min-w-0 font-medium text-ink [overflow-wrap:anywhere] hover:underline">
                        {agent.name}
                      </Link>
                      <span className="text-ink-2">
                        {STATE[agent.state]}
                        {agent.version && agent.state === "installed" ? ` · version ${agent.version}` : ""}
                        {agent.settingsWaiting ? " · its settings weren’t applied. An owner or admin must confirm them" : ""}
                        {" · "}
                        <RelativeTime date={agent.at} />
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-[13px] text-ink-2" data-testid="skill-agents-none">
                  Not installed on any agent yet.
                </p>
              )}
              <p className="mt-3 max-w-[78ch] text-[12.5px] text-ink-2">
                This is what the console installed and what each agent reported at the time. An agent’s Skills tab shows what is on the agent now, and is where you remove a skill from it.
              </p>
            </div>
          </Card>
        </Sec>
      )}

      <Sec title="Files" sub="Every file of the skill, exactly as it is installed.">
        <Card className="p-5">
          <SkillFiles files={skill.files} summary={skill.summary} />
        </Card>
      </Sec>

      {skill.setup ? (
        <Sec title="Setup" sub="What the skill needs besides its files.">
          <Card className="p-5">
            <SkillSetup setup={skill.setup} />
          </Card>
        </Sec>
      ) : null}

      <AlertDialog open={deleting} onOpenChange={(open) => !open && !busy && setDeleting(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="[overflow-wrap:anywhere]">Delete {skill.title}?</AlertDialogTitle>
            <AlertDialogDescription>This removes the skill from your organization’s list. Agents that already have it keep their copy. You can reuse the name for a new skill.</AlertDialogDescription>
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
              data-testid="skill-delete-confirm"
            >
              Delete skill
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
