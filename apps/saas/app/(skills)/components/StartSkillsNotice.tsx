"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { StartSkillView } from "../lib/skill-installs.schema";

/**
 * In the New agent dialog and Create several: the skills of the organization that a new agent
 * starts with (docs/features/skills.md). Pressing Create is the confirmation for them, so:
 *
 * - they are named before Create is pressed, each with a link to its page, where every file can be
 *   read;
 * - Create is held until the list has been read, and a list that could not be read blocks Create,
 *   with a retry, instead of installing skills nobody was shown;
 * - Create sends the versions that were shown (`shown`), and the server creates nothing when the
 *   list is not that any more: the dialog then reads it again (`reload`) and shows it.
 */
export type StartSkillsState = { status: "loading" } | { status: "failed" } | { status: "ok"; skills: StartSkillView[] };

/**
 * Reads the list while `active` (the dialog is open). `load` left out (an older caller, most demos):
 * there is no list, nothing is shown, and Create confirms no skills.
 */
export function useStartSkills(load: (() => Promise<StartSkillView[]>) | undefined, active = true) {
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });
  const [state, setState] = useState<StartSkillsState>(load ? { status: "loading" } : { status: "ok", skills: [] });
  const [changed, setChanged] = useState(false);
  const reload = useCallback(async (afterChange = false) => {
    if (!loadRef.current) return;
    setState({ status: "loading" });
    setChanged(afterChange);
    try {
      setState({ status: "ok", skills: await loadRef.current() });
    } catch {
      setState({ status: "failed" });
    }
  }, []);
  useEffect(() => {
    if (active) void reload();
  }, [active, reload]);
  return {
    state,
    /** Create may be pressed: the list was read, so what is confirmed is what is on the screen. */
    ready: state.status === "ok",
    /** What to send with Create. */
    shown: state.status === "ok" ? state.skills.map((s) => s.versionId) : undefined,
    /** The server said the list changed: read it again and say so. */
    changed,
    reload,
  };
}

export function StartSkillsNotice({ state, many, changed, onRetry }: { state: StartSkillsState; many?: boolean; changed?: boolean; onRetry?: () => void }) {
  if (state.status === "loading")
    return (
      <p className="flex items-center gap-2 text-[12.5px] text-ink-2" data-testid="start-skills-loading">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        Loading the skills {many ? "these agents start" : "this agent starts"} with…
      </p>
    );
  if (state.status === "failed")
    return (
      <div className="rounded-[10px] border border-block bg-block-soft p-3.5 text-[13px] text-ink" data-testid="start-skills-failed">
        <p className="max-w-[78ch]">
          Couldn’t load the skills {many ? "new agents start" : "a new agent starts"} with, so you can’t create {many ? "the agents" : "the agent"} yet. Creating installs those skills, so you need
          to see them first.
        </p>
        <Button type="button" size="sm" variant="outline" className="mt-2" onClick={onRetry} data-testid="start-skills-retry">
          Try again
        </Button>
      </div>
    );
  const skills = state.skills.filter((s) => s.kind !== "notes");
  const notes = state.skills.filter((s) => s.kind === "notes");
  if (!skills.length && !notes.length) return null;
  const runnable = skills.filter((s) => s.runnable > 0).length;
  const settings = skills.filter((s) => s.settings > 0).length;
  const who = many ? "Each agent" : "This agent";
  return (
    <div className="rounded-[10px] border border-line bg-bg-2 p-3.5 text-[13px] text-ink-2" data-testid="start-skills-notice">
      {changed ? (
        <p className="mb-2 max-w-[78ch] font-semibold text-ink" data-testid="start-skills-changed">
          This list changed while the dialog was open, so nothing was created. Review it, then create again.
        </p>
      ) : null}
      {skills.length ? (
        <>
          <p className="max-w-[78ch]">
            <span className="font-semibold text-ink">
              {who} starts with {skills.length === 1 ? "one skill" : `${skills.length} skills`} from your organization.
            </span>{" "}
            A skill is instructions the agent follows{runnable ? `, and ${runnable === 1 ? "one of these brings" : `${runnable} of these bring`} files the agent can run` : ""}. Creating {many ? "the agents" : "the agent"} installs{" "}
            {skills.length === 1 ? "it" : "them"} when {many ? "each agent" : "the agent"} starts, if its software supports it. Open one to read it first.
          </p>
          <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
            {skills.map((skill) => (
              <li key={skill.id} className="min-w-0 [overflow-wrap:anywhere]" data-testid="start-skill">
                <a href={`/dashboard/skills/${skill.id}`} target="_blank" rel="noopener noreferrer" className="font-medium text-brand-ink underline">
                  {skill.title}
                </a>
                <span className="text-[12.5px]">
                  {" "}
                  version {skill.version}
                  {skill.runnable ? `, ${skill.runnable === 1 ? "1 file can be run" : `${skill.runnable} files can be run`}` : ""}
                  {skill.settings ? `, sets ${skill.settings === 1 ? "1 ControlClaw setting" : `${skill.settings} ControlClaw settings`}` : ""}
                </span>
              </li>
            ))}
          </ul>
          {settings ? (
            <p className="mt-2 max-w-[78ch] text-[12.5px]" data-testid="start-skills-settings">
              Creating {many ? "the agents" : "the agent"} is also the confirmation for the ControlClaw settings {settings === 1 ? "that skill sets" : "those skills set"}, for {many ? "each agent" : "this agent"}. A
              setting not applied in the agent’s first hour stays unchanged, and the agent’s Skills tab says so.
            </p>
          ) : null}
        </>
      ) : null}
      {notes.length ? (
        <div className={skills.length ? "mt-3 border-t border-line pt-3" : undefined} data-testid="start-notes">
          <p className="max-w-[78ch]">
            <span className="font-semibold text-ink">
              {who} starts with {notes.length === 1 ? "one set of shared notes" : `${notes.length} sets of shared notes`}.
            </span>{" "}
            Notes are Markdown the agent can search and quote. Creating {many ? "the agents" : "the agent"} copies {notes.length === 1 ? "it" : "them"} to {many ? "each agent" : "the agent"} when it starts, if
            its software supports it. Open one to read it first.
          </p>
          <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
            {notes.map((set) => (
              <li key={set.id} className="min-w-0 [overflow-wrap:anywhere]" data-testid="start-notes-set">
                <a href={`/dashboard/notes/${set.id}`} target="_blank" rel="noopener noreferrer" className="font-medium text-brand-ink underline">
                  {set.title}
                </a>
                <span className="text-[12.5px]">
                  {" "}
                  version {set.version}, {set.fileCount === 1 ? "1 file" : `${set.fileCount} files`}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <p className="mt-2 max-w-[78ch] text-[12.5px]">An agent whose software is older than this starts without them, and each one’s page says so.</p>
      {skills.length ? <p className="mt-2 max-w-[78ch] text-[12.5px]">A skill the chosen template includes or switches off stays as the template sets it. Change the lists on the Skills and Shared notes pages.</p> : null}
    </div>
  );
}
