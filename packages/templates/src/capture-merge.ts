import { bundlePath, capturePrivatePath, scheduleKey } from "./ids";
import type { TemplateSummary, TemplateSummaryStep } from "./summary";

/**
 * What of a capture session's template may be added to ControlClaw's own draft
 * (docs/plans/template-ai-sessions.md, "Capture"). The rule is that ControlClaw's steps win, and it
 * is kept by what a step TOUCHES on the agent, not by how the session spelled it: a second step
 * with another id that writes the same file, sets the same setting from a parent path, installs a
 * skill of the same name or drops a file into a folder one of ControlClaw's steps installs would
 * undo or shadow a step ControlClaw vouches for. Each of those is refused here, with the reason.
 *
 * Both templates come in as summaries made by the loader (`templateSummary`), where every path a
 * step names is already in one spelling (`bundlePath`). No disk, no YAML: the console imports this
 * file, so its relative imports have no extension (see `bundle.ts`).
 */

/** A file in the agent's workspace as two spellings of it compare: one form of slashes, no `./`, no capitals. */
const target = (path: string) => bundlePath(path).replace(/^\/+|\/+$/g, "").toLowerCase();
const under = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);
/** Two config paths where one sets the other: the same, a parent, or a child. */
const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
/** The template's folder a carried skill or set of notes is in: `files/skills/<name>`, `files/notes/<set>`. */
const carried = (path: string) => /^(files\/(?:skills|notes)\/[^/]+)\//.exec(path)?.[1] ?? null;

/** The template files a step uses: its scripts, the file it writes from, the folder a skill or a set of notes comes from. */
function uses(step: TemplateSummaryStep): string[] {
  return [step.run?.apply, step.run?.verify, step.writes?.from, step.skill?.from, step.notes?.from].filter((path): path is string => typeof path === "string").map((path) => bundlePath(path).replace(/\/+$/, ""));
}

type Claims = { ids: Set<string>; targets: string[]; config: string[]; skills: Set<string>; notes: Set<string>; plugins: Set<string>; servers: Set<string>; jobs: Set<string>; folders: Set<string>; files: Set<string> };

function claimsOf(summary: TemplateSummary, files: string[]): Claims {
  const paths = files.map((path) => bundlePath(path));
  const claims: Claims = { ids: new Set(), targets: [], config: [], skills: new Set(), notes: new Set(), plugins: new Set(), servers: new Set(), jobs: new Set(), folders: new Set(), files: new Set(paths) };
  for (const path of paths) {
    const folder = carried(path);
    if (folder) claims.folders.add(folder);
  }
  for (const step of summary.steps) {
    claims.ids.add(step.id);
    if (step.writes) claims.targets.push(target(step.writes.path));
    if (step.config) claims.config.push(step.config.path);
    if (step.skill) {
      claims.skills.add(step.skill.name.toLowerCase());
      claims.folders.add(`files/skills/${step.skill.name}`);
      // Where the skill is on the agent: a file written there by another step is part of that skill.
      claims.targets.push(`skills/${step.skill.name.toLowerCase()}`);
    }
    if (step.notes) {
      claims.notes.add(step.notes.set.toLowerCase());
      claims.folders.add(`files/notes/${step.notes.set}`);
    }
    if (step.plugin) claims.plugins.add(step.plugin.id.toLowerCase());
    if (step.mcp) claims.servers.add(step.mcp.name.toLowerCase());
    if (step.schedule) claims.jobs.add(scheduleKey(step.schedule.name));
  }
  // A skill ControlClaw's draft carries as plain files (`skills/<name>/…` written by file steps) is one it installs too.
  for (const written of [...claims.targets]) {
    const skill = /^(skills\/[^/]+)\//.exec(written)?.[1];
    if (skill) claims.targets.push(skill);
  }
  return claims;
}

export type CaptureMerge = {
  /** The ids of the session's steps that may be added, in the session's order. */
  steps: string[];
  /** The session's files that may be added. Never `template.yaml`. */
  files: string[];
  /** Every step and file that is not taken, each with why, for the person who reads the draft. */
  leftOut: string[];
};

export function mergeCaptureSession(ours: TemplateSummary, ourFiles: string[], session: TemplateSummary, sessionFiles: string[], shown: (text: string) => string = (text) => text): CaptureMerge {
  const mine = claimsOf(ours, ourFiles);
  const leftOut: string[] = [];
  const files: string[] = [];
  const notTaken: string[] = [];
  for (const raw of sessionFiles) {
    const path = bundlePath(raw);
    if (path === "template.yaml") continue;
    const folder = [...mine.folders].find((f) => under(path.toLowerCase(), f.toLowerCase()));
    const why = capturePrivatePath(path)
      ? "a template never holds what the agent remembers, what it knows about its person, conversations or logins"
      : mine.files.has(path) || [...mine.files].some((f) => f.toLowerCase() === path.toLowerCase())
        ? "the draft has ControlClaw's own copy of that file"
        : folder
          ? `it is in ${folder}, a folder one of ControlClaw's own steps installs whole`
          : null;
    if (why) {
      notTaken.push(path);
      leftOut.push(`The session's file ${shown(path)} was not added: ${why}.`);
    } else files.push(path);
  }
  const steps: string[] = [];
  const taken: Claims = { ids: new Set(), targets: [], config: [], skills: new Set(), notes: new Set(), plugins: new Set(), servers: new Set(), jobs: new Set(), folders: new Set(), files: new Set() };
  for (const step of session.steps) {
    const id = shown(step.id);
    const writes = step.writes ? target(step.writes.path) : null;
    // Against ControlClaw's steps, and against the session's own earlier ones: the first to touch a thing has it.
    const clash = (claims: Claims, whose: string): string | null => {
      if (claims.ids.has(step.id)) return `${whose} already has a step with that name`;
      if (step.config && claims.config.some((path) => overlaps(path, step.config!.path))) return `${whose} already sets ${shown(claims.config.find((path) => overlaps(path, step.config!.path))!)}, which is the same OpenClaw setting, a part of it or the whole it is part of`;
      if (writes && claims.targets.some((t) => under(writes, t) || under(t, writes))) return `${whose} already writes ${shown(step.writes!.path)} on the agent, or the folder it is in`;
      if (step.skill && (claims.skills.has(step.skill.name.toLowerCase()) || claims.targets.some((t) => under(t, `skills/${step.skill!.name.toLowerCase()}`)))) return `${whose} already installs the skill ${shown(step.skill.name)}`;
      if (step.notes && claims.notes.has(step.notes.set.toLowerCase())) return `${whose} already has the notes ${shown(step.notes.set)}`;
      if (step.plugin && claims.plugins.has(step.plugin.id.toLowerCase())) return `${whose} already has a step for the plugin ${shown(step.plugin.id)}`;
      if (step.mcp && claims.servers.has(step.mcp.name.toLowerCase())) return `${whose} already has a step for the MCP server ${shown(step.mcp.name)}`;
      if (step.schedule && claims.jobs.has(scheduleKey(step.schedule.name))) return `${whose} already schedules the job ${shown(step.schedule.name)}`;
      return null;
    };
    const lost = uses(step).map((path) => notTaken.find((gone) => under(gone, path))).find(Boolean);
    const privately = writes && capturePrivatePath(step.writes!.path);
    const why =
      step.kind === "controlclaw.setting"
        ? "a ControlClaw setting never comes from a session. ControlClaw adds this agent's settings itself"
        : step.bundle
          ? "a session's template uses no bundle"
          : privately
            ? `it writes ${shown(step.writes!.path)}, and a template never writes what the agent remembers, what it knows about its person, conversations or logins`
            : (clash(mine, "the draft") ?? clash(taken, "an earlier step of the session") ?? (lost ? `it uses ${shown(lost)}, which is not taken from the session, so it would run with another file than the session wrote` : null));
    if (why) {
      leftOut.push(`The session's step "${id}" was not added: ${why}.`);
      continue;
    }
    steps.push(step.id);
    const one = claimsOf({ ...session, steps: [step] }, []);
    taken.ids.add(step.id);
    taken.targets.push(...one.targets);
    taken.config.push(...one.config);
    for (const key of ["skills", "notes", "plugins", "servers", "jobs"] as const) for (const name of one[key]) taken[key].add(name);
  }
  return { steps, files, leftOut };
}
