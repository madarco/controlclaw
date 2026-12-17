"use client";

import { ADOPTED_SKILLS_LINE } from "@/app/(vm)/lib/adopted";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { Blocks, Loader2, RefreshCw } from "lucide-react";
import Link from "next/link";
import { orpc } from "@/lib/orpc.client";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Card, Disclosure, EmptyState, Sec, ServiceRow } from "@/app/(dashboard)/components/console-ui";
import type { AgentSkillsView, NotesRow, SkillGroupId, SkillRow, SkillUpdate } from "../lib/skills.schema";
import { SkillOnAgentsLive } from "./SkillOnAgents";
import { SkillCapturePanel } from "./SkillCapturePanel";

const GROUPS: Record<SkillGroupId, { title: string; sub: string; none: string }> = {
  controlclaw: { title: "From ControlClaw", sub: "On every agent. They come with the agent’s software and change when you update it.", none: "None on this agent." },
  organization: { title: "From your organization", sub: "From your organization’s skills, or installed by the template this agent has.", none: "None. New agents start with the skills your organization marks for them on the Skills page, and a template can include one." },
  agent: {
    title: "Written by this agent",
    sub: "Skills the agent wrote, and any other skill not from ControlClaw or its template. ControlClaw never changes these.",
    none: "None yet. An agent writes a skill when it learns how to do something it will do again.",
  },
  openclaw: { title: "Came with OpenClaw", sub: "Part of OpenClaw. Some need a program or an account the agent doesn’t have, and stay unused until it does.", none: "None." },
};

const NEED: Record<string, string> = { bin: "the program", env: "the variable", config: "the setting" };
const SYSTEM: Record<string, string> = { darwin: "macOS", linux: "Linux", win32: "Windows" };

/** `bin:gog` as "the program gog", `os:darwin` as "macOS". */
function need(missing: string): string {
  const at = missing.indexOf(":");
  const [kind, name] = [missing.slice(0, at), missing.slice(at + 1)];
  if (kind === "os") return SYSTEM[name] ?? name;
  return `${NEED[kind] ?? "something called"} ${name}`;
}

function stateLine(skill: SkillRow): string | null {
  if (skill.state === "hidden") return "Not used. The agent has its own skill with this name, and OpenClaw uses that one.";
  if (skill.state === "off") return "Switched off. The agent doesn’t use it.";
  if (skill.state === "not-ready") return skill.missing.length ? `Not ready. It needs ${skill.missing.map(need).join(", ")}.` : "Not ready. OpenClaw can’t use it as it is.";
  return null;
}

const CHANGED: Partial<Record<SkillGroupId, string>> = {
  controlclaw: "Not as ControlClaw ships it. It was changed on this agent, or the agent needs an update.",
  organization: "Changed on this agent. Its files aren’t the ones your organization has for it.",
};

/** "Version 3 is available. This agent has version 2." */
const updateLine = (update: SkillUpdate) => `Version ${update.latest} is available.${update.has ? ` This agent has version ${update.has}.` : ""}`;

function Rows({ group, skills, canManage, busy, onSwitch, onRemove, onRestore, onUpdate, onSave }: { group: SkillGroupId; skills: SkillRow[]; canManage: boolean; busy: string | null; onSwitch?: (skill: SkillRow, enabled: boolean) => void; onRemove?: (skill: SkillRow) => void; onRestore?: (skill: SkillRow) => void; onUpdate?: (name: string, update: SkillUpdate) => void; onSave?: (skill: SkillRow) => void }) {
  return (
    <>
      {skills.map((skill) => (
        <ServiceRow
          key={skill.key}
          // Up to three buttons and a switch: on a narrow screen they go under the name, never off the side.
          className="flex-wrap gap-y-2 [&>div:first-child]:basis-[13rem] [&>div:last-child]:max-w-full [&>div:last-child]:flex-wrap [&>div:last-child]:justify-end"
          data-testid={`skill-row-${skill.key}`}
          off={skill.state !== "ready"}
          name={
            <>
              <span className="truncate font-mono text-[13px]">{skill.name}</span>
            </>
          }
          desc={stateLine(skill)}
          note={
            skill.changed || skill.settingsWaiting || skill.update || skill.deleted ? (
              <>
                {skill.deleted ? <span data-testid={`skill-deleted-${skill.key}`}>Deleted from your organization’s skills. This agent keeps its copy, with nothing to update or restore. Remove it here if you no longer want it. </span> : null}
                {skill.update ? <span data-testid={`skill-update-${skill.key}`}>{updateLine(skill.update)} </span> : null}
                {skill.changed && !skill.deleted ? <span data-testid={`skill-changed-${skill.key}`}>{CHANGED[group]}</span> : null}
                {skill.changed && skill.settingsWaiting ? " " : null}
                {skill.settingsWaiting ? <span data-testid={`skill-settings-waiting-${skill.key}`}>Its ControlClaw settings weren’t applied. An owner or admin has to confirm them.</span> : null}
              </>
            ) : null
          }
          right={
            <>
              {busy === skill.key ? <Loader2 className="h-4 w-4 animate-spin text-ink-2" /> : null}
              {skill.savable && canManage && onSave ? (
                <Button size="sm" variant="outline-surface" disabled={busy !== null} onClick={() => onSave(skill)} data-testid={`skill-save-${skill.key}`}>
                  Save to your organization’s skills
                </Button>
              ) : null}
              {skill.update && canManage && onUpdate ? (
                <Button size="sm" variant="outline-surface" disabled={busy !== null} onClick={() => onUpdate(skill.name, skill.update!)} data-testid={`skill-update-button-${skill.key}`}>
                  Update to version {skill.update.latest}
                </Button>
              ) : null}
              {skill.canRestore && canManage && onRestore ? (
                <Button size="sm" variant="outline-surface" disabled={busy !== null} onClick={() => onRestore(skill)} data-testid={`skill-restore-${skill.key}`}>
                  Restore
                </Button>
              ) : null}
              {skill.removable && canManage && onRemove ? (
                <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => onRemove(skill)} data-testid={`skill-remove-${skill.key}`}>
                  Remove
                </Button>
              ) : null}
              <Switch
                checked={skill.enabled}
                disabled={!canManage || !onSwitch || busy !== null || skill.state === "hidden"}
                onCheckedChange={(on) => onSwitch?.(skill, on)}
                aria-label={`${skill.enabled ? "Switch off" : "Switch on"} ${skill.name}`}
                data-testid={`skill-switch-${skill.key}`}
              />
            </>
          }
        />
      ))}
    </>
  );
}

const NOTES_FROM: Record<NotesRow["from"], string> = {
  organization: "From your organization’s shared notes.",
  template: "Included in this agent’s template.",
  agent: "Not from your organization’s shared notes or this agent’s template. It was written on the agent.",
};
const NOTES_LOCKED = "This agent’s disk is locked. Its notes are in the encrypted part and aren’t lost. They can be read again once the disk is unlocked.";
const NOTES_STATE: Record<Exclude<NotesRow["state"], "ok" | "locked">, Record<"organization" | "template", string>> = {
  changed: { organization: "Changed on this agent. Its files differ from the ones your organization sent.", template: "Changed on this agent. Its files differ from the template’s." },
  missing: { organization: "Not on this agent any more. It was deleted there.", template: "Not on this agent. Apply the template again to put it there." },
};

/**
 * The sets of shared notes on an agent: Markdown its memory search reads. One row per set, with
 * what the console knows of it. `onRestore` and `onRemove` left out render the rows read-only.
 */
export function AgentNotesGroup({ notes, canManage, busy = null, error = null, onRestore, onRemove, onUpdate }: { notes: NotesRow[]; canManage: boolean; busy?: string | null; error?: string | null; onRestore?: (set: NotesRow) => void; onRemove?: (set: NotesRow) => void; onUpdate?: (name: string, update: SkillUpdate) => void }) {
  return (
    <div data-testid="skills-group-notes">
      <div className="mb-2">
        <h3 className="text-[14px] font-semibold text-ink">Shared notes</h3>
        <p className="text-[12.5px] text-ink-2">
          Knowledge your organization wrote for its agents. The agent searches it and isn’t meant to change it. Accidental edits to the notes folder are blocked, but the agent itself can still change it. This page marks any set changed there.
        </p>
      </div>
      {error ? (
        <p className="mb-2 text-[13px] text-block-fg" data-testid="notes-error">
          {error}
        </p>
      ) : null}
      <Card>
        {notes.length ? (
          notes.map((set) => (
            <ServiceRow
              key={set.name}
              className="flex-wrap gap-y-2 [&>div:first-child]:basis-[13rem] [&>div:last-child]:max-w-full [&>div:last-child]:flex-wrap [&>div:last-child]:justify-end"
              data-testid={`notes-row-${set.name}`}
              off={set.state === "missing" || set.state === "locked"}
              name={<span className="truncate font-mono text-[13px]">{set.name}</span>}
              desc={NOTES_FROM[set.from]}
              note={
                (set.state !== "ok" && set.from !== "agent") || set.update ? (
                  <>
                    {set.update ? <span data-testid={`notes-update-${set.name}`}>{updateLine(set.update)} </span> : null}
                    {set.state !== "ok" && set.from !== "agent" ? <span data-testid={`notes-${set.state}-${set.name}`}>{set.state === "locked" ? NOTES_LOCKED : NOTES_STATE[set.state][set.from]}</span> : null}
                  </>
                ) : null
              }
              right={
                <>
                  {busy === set.name ? <Loader2 className="h-4 w-4 animate-spin text-ink-2" /> : null}
                  {set.update && set.state !== "locked" && canManage && onUpdate ? (
                    <Button size="sm" variant="outline-surface" disabled={busy !== null} onClick={() => onUpdate(set.name, set.update!)} data-testid={`notes-update-button-${set.name}`}>
                      Update to version {set.update.latest}
                    </Button>
                  ) : null}
                  {set.canRestore && canManage && onRestore ? (
                    <Button size="sm" variant="outline-surface" disabled={busy !== null} onClick={() => onRestore(set)} data-testid={`notes-restore-${set.name}`}>
                      Restore
                    </Button>
                  ) : null}
                  {set.state !== "locked" && (set.state !== "missing" || set.from === "organization") && canManage && onRemove ? (
                    <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => onRemove(set)} data-testid={`notes-remove-${set.name}`}>
                      Remove
                    </Button>
                  ) : null}
                </>
              }
            />
          ))
        ) : (
          <div className="px-4 py-3 text-[13px] text-ink-2" data-testid="notes-none">
            None. New agents start with the sets your organization marks for them on the{" "}
            <Link href="/dashboard/notes" className="underline underline-offset-2">
              Shared notes
            </Link>{" "}
            page.
          </div>
        )}
      </Card>
    </div>
  );
}

const STATUS_TEXT: Record<Exclude<AgentSkillsView["status"], "ok">, { title: string; text: string }> = {
  off: { title: "The agent isn’t running", text: "Its skills are read from the agent itself. Start it to see them." },
  old: { title: "Update this agent to see its skills", text: "Its software is older than this page. Update it from the Home tab." },
  unreachable: { title: "The agent didn’t respond", text: "Its skills are read from the agent itself. Press Refresh to try again." },
};

/** The four groups, without fetching. `onSwitch` left out renders every switch read-only. */
export function AgentSkillsGroups({ view, busy = null, error = null, onSwitch, onRemove, onRestore, onUpdate, onSave, notes }: { view: AgentSkillsView; busy?: string | null; error?: string | null; onSwitch?: (skill: SkillRow, enabled: boolean) => void; onRemove?: (skill: SkillRow) => void; /** Put a changed skill back as it was installed. */ onRestore?: (skill: SkillRow) => void; /** Start an update of a skill or a set on this agent, with a code. */ onUpdate?: (name: string, update: SkillUpdate) => void; /** Ask the agent for a skill it wrote, to save it in the organization’s skills. Left out: the button is not shown. */ onSave?: (skill: SkillRow) => void; /** The shared notes group’s own state and actions. */ notes?: { busy?: string | null; error?: string | null; onRestore?: (set: NotesRow) => void; onRemove?: (set: NotesRow) => void } }) {
  if (view.status !== "ok") {
    const status = STATUS_TEXT[view.status];
    return (
      <Card>
        <EmptyState icon={Blocks} title={status.title} data-testid={`skills-${view.status}`}>
          {status.text}
        </EmptyState>
      </Card>
    );
  }
  return (
    <>
      {error ? (
        <p className="text-[13px] text-block-fg" data-testid="skills-error">
          {error}
        </p>
      ) : null}
      {view.groups.map((group) => {
        const text = GROUPS[group.id];
        const ready = group.skills.filter((s) => s.state === "ready").length;
        const rows = <Rows group={group.id} skills={group.skills} canManage={view.canManage} busy={busy} onSwitch={onSwitch} onRemove={onRemove} onRestore={onRestore} onUpdate={onUpdate} onSave={onSave} />;
        // OpenClaw brings dozens; they stay folded so the agent's own are what the page shows.
        if (group.id === "openclaw") {
          return (
            <Disclosure key={group.id} title={text.title} meta={`${group.skills.length} skills, ${ready} ready`} data-testid="skills-group-openclaw">
              <p className="mb-2 text-[12.5px] text-ink-2">{text.sub}</p>
              <div className="-ml-4 rounded-[10px] border border-line max-sm:-ml-[26px]">{group.skills.length ? rows : <div className="px-4 py-3 text-[13px] text-ink-2">{text.none}</div>}</div>
            </Disclosure>
          );
        }
        return (
          <Fragment key={group.id}>
            <div data-testid={`skills-group-${group.id}`}>
              <div className="mb-2">
                <h3 className="text-[14px] font-semibold text-ink">{text.title}</h3>
                <p className="text-[12.5px] text-ink-2">{text.sub}</p>
              </div>
              <Card>{group.skills.length ? rows : <div className="px-4 py-3 text-[13px] text-ink-2">{text.none}</div>}</Card>
            </div>
            {/* What the organization wrote for the agent to know, after what it wrote for the agent to do. */}
            {group.id === "organization" && view.notes ? <AgentNotesGroup notes={view.notes} canManage={view.canManage} busy={notes?.busy} error={notes?.error} onRestore={notes?.onRestore} onRemove={notes?.onRemove} onUpdate={onUpdate} /> : null}
          </Fragment>
        );
      })}
      {view.truncated ? <p className="text-[12.5px] text-ink-2">This agent has more skills than the page shows. The first 300 are listed.</p> : null}
    </>
  );
}

/**
 * Asking before a skill is removed from an agent. `changed`: the agent answered that its copy is
 * not the one that was installed, and nothing was removed; the person is asked again.
 */
export function RemoveSkillDialog({ skill, changed, busy, error, onConfirm, onClose }: { skill: SkillRow | null; changed: boolean; busy: boolean; error: string | null; onConfirm: () => void; onClose: () => void }) {
  return (
    <AlertDialog open={!!skill} onOpenChange={(open) => !open && !busy && onClose()}>
      <AlertDialogContent data-testid="skill-remove-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">{changed ? `${skill?.name} changed on this agent` : `Remove ${skill?.name} from this agent?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {changed
              ? "The agent’s copy differs from the one installed: the agent, or someone on its Files page, changed it. Nothing was removed. Removing it now deletes those changes. To keep them, copy the skill’s folder from the agent’s Files page first."
              : "This deletes the skill’s folder from the agent, and the agent stops using it from its next conversation. It stays in your organization’s skills. Other agents keep theirs."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error ? (
          <p className="text-[12.5px] text-block-fg" data-testid="skill-remove-error">
            {error}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={(e) => {
              e.preventDefault();
              onConfirm();
            }}
            data-testid="skill-remove-confirm"
          >
            {busy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
            {changed ? "Remove it anyway" : "Remove"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * An agent's Skills tab (docs/features/skills.md): every skill the agent has, in four groups, with a
 * switch for each. The list is read from the agent when the tab opens, after a switch, and when
 * Refresh is pressed. It is not polled: each read runs OpenClaw's own command on the agent.
 */
export function AgentSkillsSection({ vmId, canManage, adopted = false }: { vmId: string; canManage: boolean; /** An agent the organization runs (docs/plans/byoc.md): no installing from the directory. */ adopted?: boolean }) {
  const [view, setView] = useState<AgentSkillsView | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The newest read wins: an older one that answers late does not put its list back.
  const reads = useRef(0);

  const refresh = useCallback(async () => {
    const read = ++reads.current;
    setLoading(true);
    try {
      const next = await orpc.skills.agent({ vmId });
      if (read !== reads.current) return;
      setView(next);
      setFailed(false);
    } catch {
      if (read === reads.current) setFailed(true);
    } finally {
      if (read === reads.current) setLoading(false);
    }
  }, [vmId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const [removing, setRemoving] = useState<{ skill: SkillRow; changed: boolean } | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  const onSwitch = async (skill: SkillRow, enabled: boolean) => {
    setBusy(skill.key);
    setError(null);
    try {
      await orpc.skills.setEnabled({ vmId, name: skill.name, enabled });
      // The agent has taken it. Show the switch where it now is; whether the skill is ready is only
      // known after the list is read again, so a row is never called ready here.
      setView((v) => v && { ...v, groups: v.groups.map((g) => ({ ...g, skills: g.skills.map((s) => (s.name === skill.name ? { ...s, enabled, state: !enabled && s.state !== "hidden" ? "off" : s.state } : s)) })) });
      await refresh();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Couldn’t make the change.");
    } finally {
      setBusy(null);
    }
  };

  const [notesBusy, setNotesBusy] = useState<string | null>(null);
  const [notesError, setNotesError] = useState<string | null>(null);
  const [removingNotes, setRemovingNotes] = useState<NotesRow | null>(null);
  const notesAction = async (set: NotesRow, action: "restore" | "remove") => {
    setNotesBusy(set.name);
    setNotesError(null);
    try {
      if (action === "restore") await orpc.skills.restoreNotes({ vmId, name: set.name });
      else await orpc.skills.removeNotes({ vmId, name: set.name });
      setRemovingNotes(null);
      await refresh();
    } catch (err) {
      setRemovingNotes(null);
      setNotesError(err instanceof Error && err.message && err.message.length < 300 ? err.message : action === "restore" ? "Couldn’t restore the notes. Try again in a moment." : "Couldn’t remove the notes. Try again in a moment.");
    } finally {
      setNotesBusy(null);
    }
  };

  // A skill the agent wrote, asked for to be saved in the organization's skills: the dialog first, then the request.
  const [saving, setSaving] = useState<string | null>(null);
  const waitingForSkill = view?.capture?.state === "asked";
  useEffect(() => {
    if (!waitingForSkill) return;
    const timer = setInterval(() => void refresh(), 5000);
    return () => clearInterval(timer);
  }, [waitingForSkill, refresh]);

  // An update on this agent: the same coded install as on the skill's page, for this agent alone.
  const [updating, setUpdating] = useState<{ name: string; update: SkillUpdate } | null>(null);
  const restoreSkill = async (skill: SkillRow) => {
    setBusy(skill.key);
    setError(null);
    try {
      await orpc.skills.restore({ vmId, name: skill.name });
      await refresh();
    } catch (err) {
      setError(err instanceof Error && err.message && err.message.length < 300 ? err.message : "Couldn’t restore the skill. Try again in a moment.");
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!removing) return;
    setRemoveBusy(true);
    setRemoveError(null);
    try {
      const answer = await orpc.skills.remove({ vmId, name: removing.skill.name, ...(removing.changed ? { evenIfChanged: true } : {}) });
      if (!answer.removed) return setRemoving({ skill: removing.skill, changed: true });
      setRemoving(null);
      await refresh();
    } catch (err) {
      setRemoveError(err instanceof Error && err.message && err.message.length < 200 ? err.message : "Couldn’t remove the skill. Try again in a moment.");
    } finally {
      setRemoveBusy(false);
    }
  };

  return (
    <Sec
      id="skills"
      icon={Blocks}
      title="Skills"
      sub={
        canManage
          ? "What this agent knows how to do. A skill is a set of instructions the agent reads when a task matches. Switch one off and the agent stops using it in its next conversation."
          : "What this agent knows how to do. A skill is a set of instructions the agent reads when a task matches. Owners and admins can switch one off."
      }
      right={
        <Button size="sm" variant="outline-surface" onClick={() => (setNotesError(null), void refresh())} disabled={loading || busy !== null} data-testid="skills-refresh">
          {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          Refresh
        </Button>
      }
      data-testid="agent-section-skills"
    >
      {adopted ? (
        <p className="mt-0 mb-3 text-[13px] text-ink-2" data-testid="agent-skills-adopted">
          {ADOPTED_SKILLS_LINE}
        </p>
      ) : null}
      {view ? (
        <>
          <AgentSkillsGroups
            view={view}
            busy={busy}
            error={error}
            onSwitch={view.canManage ? onSwitch : undefined}
            onRemove={view.canManage ? (skill) => (setRemoveError(null), setRemoving({ skill, changed: false })) : undefined}
            onRestore={view.canManage ? (skill) => void restoreSkill(skill) : undefined}
            onUpdate={view.canManage && !adopted ? (name, update) => setUpdating({ name, update }) : undefined}
            onSave={view.capture ? (skill) => setSaving(skill.name) : undefined}
            notes={view.canManage ? { busy: notesBusy, error: notesError, onRestore: (set) => void notesAction(set, "restore"), onRemove: (set) => (setNotesError(null), setRemovingNotes(set)) } : { error: notesError }}
          />
          <SkillCapturePanel
            capture={view.capture}
            vmId={vmId}
            asking={saving}
            onAskingChange={setSaving}
            actions={{
              onStart: async (name, replace) => {
                await orpc.skills.capture.start({ vmId, name, ...(replace ? { replace: true } : {}) });
                await refresh();
              },
              onDiscard: async () => {
                await orpc.skills.capture.discard({ vmId });
                await refresh();
              },
            }}
          />
          {updating ? (
            <div className="mt-4 rounded-[10px] border border-line bg-surface px-4 py-3" data-testid="skill-update-panel">
              <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-[13px] font-semibold text-ink [overflow-wrap:anywhere]">
                  Update {updating.name} to version {updating.update.latest} on this agent
                </span>
                <button type="button" className="text-[13px] font-medium text-ink underline underline-offset-[3px]" onClick={() => (setUpdating(null), void refresh())} data-testid="skill-update-close">
                  Close
                </button>
              </div>
              <SkillOnAgentsLive key={`${updating.update.skillId}:${updating.update.latest}`} skillId={updating.update.skillId} only={vmId} onOver={() => void refresh()} />
            </div>
          ) : null}
          <AlertDialog open={!!removingNotes} onOpenChange={(open) => !open && notesBusy === null && setRemovingNotes(null)}>
            <AlertDialogContent data-testid="notes-remove-dialog">
              <AlertDialogHeader>
                <AlertDialogTitle className="[overflow-wrap:anywhere]">Remove the notes {removingNotes?.name} from this agent?</AlertDialogTitle>
                <AlertDialogDescription>
                  {removingNotes?.from === "organization"
                    ? "This deletes the set from this agent, and the agent stops finding it when it searches. It stays in your organization’s shared notes. Other agents keep theirs."
                    : "This deletes the set from this agent, and the agent stops finding it when it searches. ControlClaw has no copy of it."}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={notesBusy !== null}>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  disabled={notesBusy !== null}
                  onClick={(e) => {
                    e.preventDefault();
                    if (removingNotes) void notesAction(removingNotes, "remove");
                  }}
                  data-testid="notes-remove-confirm"
                >
                  {notesBusy !== null ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
                  Remove
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
          <RemoveSkillDialog skill={removing?.skill ?? null} changed={removing?.changed ?? false} busy={removeBusy} error={removeError} onConfirm={() => void remove()} onClose={() => setRemoving(null)} />
        </>
      ) : (
        <Card>
          <div className="flex items-center gap-2 px-4 py-[14px] text-[13px] text-ink-2" data-testid="skills-loading">
            {failed ? (
              "Couldn’t load this agent’s skills. Press Refresh to try again."
            ) : (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading the agent’s skills…
              </>
            )}
          </div>
        </Card>
      )}
    </Sec>
  );
}
