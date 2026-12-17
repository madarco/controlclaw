import { z } from "zod";

/**
 * The agent's skills report, as the console accepts it (docs/features/skills.md). The agent is not
 * trusted: every name is checked against a pattern, every enum against its list, every text has a
 * length, and what does not pass is dropped. Nothing here is ever rendered as HTML.
 *
 * Who a skill is from is not taken from the agent either. The record beside an installed `SKILL.md`
 * is a file the agent's own user can write, so the console ignores what it says: a skill is one of
 * ours, or one the organization installed, only when the console itself knows that name with that
 * content hash (`ExpectedSkills`). Anything else is listed as the agent's own.
 *
 * The list of places mirrors `rust/bins/vm-agent/src/platform/skills.rs`.
 */

export const SKILL_PLACES = ["managed", "workspace", "workshop", "openclaw"] as const;
export type SkillPlace = (typeof SKILL_PLACES)[number];
export const MAX_REPORTED_SKILLS = 300;

/** Also one part of a config path on the agent: no dots, no spaces, and not a name every object has (`constructor`). */
export const skillNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
  .refine((name) => !(name in {}));
const hash = z.string().regex(/^[0-9a-f]{64}$/);

const reportedSkillSchema = z.object({
  name: skillNameSchema,
  where: z.enum(SKILL_PLACES),
  enabled: z.boolean(),
  eligible: z.boolean(),
  /** `bin:gog`, `env:NAME`, `config:path`, `os:darwin`: what the skill needs and does not have. */
  missing: z.array(z.string().regex(/^(bin|env|config|os):[A-Za-z0-9_.@/:-]{1,95}$/)).max(8).catch([]),
  /** A managed skill's folder as it is now. Null: it cannot be read as a skill. Not sent: unknown. */
  currentHash: hash.nullable().optional().catch(undefined),
  hidden: z.literal(true).optional().catch(undefined),
  /** The agent's own skill, in its workspace's skills folder: the one place it can be read from to be saved. */
  own: z.literal(true).optional().catch(undefined),
});
export type ReportedSkill = z.infer<typeof reportedSkillSchema>;

/** A set of shared notes' name: its folder on the agent. */
export const notesNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
export const MAX_REPORTED_NOTES = 60;
/** One set in the agent's notes folder: its name and the hash of its files as they are now (null: not readable as a set). */
const reportedNotesSchema = z.object({ name: notesNameSchema, hash: hash.nullable().catch(null) });
export type ReportedNotes = z.infer<typeof reportedNotesSchema>;

/**
 * What the agent sent, with every skill that does not pass left out. Null when it is not a report at
 * all. `notes` is null when the agent's software does not report its shared notes yet.
 */
export function parseSkillsReport(raw: unknown): { skills: ReportedSkill[]; truncated: boolean; notes: ReportedNotes[] | null; /** The agent's disk is encrypted and locked: its notes are in the locked part. */ notesLocked: boolean } | null {
  if (typeof raw !== "object" || raw === null || !Array.isArray((raw as { skills?: unknown }).skills)) return null;
  const sent = (raw as { skills: unknown[]; truncated?: unknown }).skills;
  const skills: ReportedSkill[] = [];
  const seen = new Set<string>();
  for (const entry of sent.slice(0, MAX_REPORTED_SKILLS)) {
    const parsed = reportedSkillSchema.safeParse(entry);
    if (!parsed.success) continue;
    const key = `${parsed.data.where}:${parsed.data.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    skills.push(parsed.data);
  }
  const sentNotes = (raw as { notes?: unknown }).notes;
  const notes: ReportedNotes[] = [];
  if (Array.isArray(sentNotes)) {
    for (const entry of sentNotes.slice(0, MAX_REPORTED_NOTES)) {
      const parsed = reportedNotesSchema.safeParse(entry);
      if (parsed.success && !notes.some((n) => n.name === parsed.data.name)) notes.push(parsed.data);
    }
  }
  return { skills, truncated: sent.length > MAX_REPORTED_SKILLS || (raw as { truncated?: unknown }).truncated === true, notes: Array.isArray(sentNotes) ? notes : null, notesLocked: (raw as { notesLocked?: unknown }).notesLocked === true };
}

/** The four groups on the Skills tab. */
export const SKILL_GROUPS = ["controlclaw", "organization", "agent", "openclaw"] as const;
export type SkillGroupId = (typeof SKILL_GROUPS)[number];

export type SkillRow = {
  /** Unique on the page: a managed skill and the agent's own can have the same name. */
  key: string;
  name: string;
  where: SkillPlace;
  enabled: boolean;
  /** `ready`: the agent can use it. `not-ready`: on, but something it needs is missing. */
  state: "ready" | "not-ready" | "off" | "hidden";
  missing: string[];
  /** One the console knows, whose files on the agent are not the ones the console expects. */
  changed: boolean;
  /** Installed from the organization's skills directory, so it can be removed from this agent. */
  removable: boolean;
  /** Changed here, and the console can ask the agent to put back the version it was given. No code: nothing new reaches the agent. */
  canRestore: boolean;
  /** The organization has another current version than the one this agent was given. An update installs it, with a code. */
  update: SkillUpdate | null;
  /** One the agent wrote in its own workspace: an owner or admin can ask the agent for its files, to save it in the organization's skills. */
  savable: boolean;
  /** The organization deleted this skill from its directory. The agent keeps its copy; there is nothing to update to or put back. */
  deleted: boolean;
  /** Installed from the directory, and the ControlClaw settings it sets were not applied: an owner or admin has to confirm them. */
  settingsWaiting: boolean;
};

/**
 * A set of shared notes on an agent's Skills tab.
 *
 * The notes folder is protected from accidental edits, not from the agent itself, and what the
 * agent says about a set is not trusted. A set is your organization's only when the console's own
 * record says it put that set on this agent, and `changed` compares the hash the agent reports
 * with the hash of the version the console sent.
 */
export type NotesRow = {
  name: string;
  /** `organization`: the console put it there. `template`: the template this agent has carries it. `agent`: neither. */
  from: "organization" | "template" | "agent";
  /**
   * `changed`: the files are not the ones that were sent. `missing`: the set is not on the agent any
   * more. `locked`: the agent's disk is encrypted and locked, so the set cannot be read; it is not gone.
   */
  state: "ok" | "changed" | "missing" | "locked";
  /** Changed or missing, and the console can ask the agent to put back the version it was given. */
  canRestore: boolean;
  /** The organization has another current version of the set than the one this agent was given. */
  update: SkillUpdate | null;
};

/** What the console itself knows should be in an agent's notes folder, as name -> hash of the set. */
export type ExpectedNotes = { organization: Readonly<Record<string, string>>; template: Readonly<Record<string, string>>; updates?: Readonly<Record<string, SkillUpdate>> };

export function notesRows(reported: ReportedNotes[], expected: ExpectedNotes, locked = false): NotesRow[] {
  // Locked: what the agent lists says nothing. The sets the console put there are named, as locked.
  const update = (name: string) => (expected.updates && Object.hasOwn(expected.updates, name) ? (expected.updates[name] as SkillUpdate) : null);
  if (locked) return Object.keys(expected.organization).sort().map((name) => ({ name, from: "organization", state: "locked", canRestore: false, update: null }));
  const said = new Map(reported.map((n) => [n.name, n.hash]));
  const rows: NotesRow[] = [];
  const row = (name: string, from: "organization" | "template", wanted: string): NotesRow => {
    const state = !said.has(name) ? "missing" : said.get(name) === wanted ? "ok" : "changed";
    return { name, from, state, canRestore: from === "organization" && state !== "ok", update: from === "organization" ? update(name) : null };
  };
  for (const [name, wanted] of Object.entries(expected.organization)) rows.push(row(name, "organization", wanted));
  for (const [name, wanted] of Object.entries(expected.template)) if (!Object.hasOwn(expected.organization, name)) rows.push(row(name, "template", wanted));
  for (const name of said.keys()) if (!Object.hasOwn(expected.organization, name) && !Object.hasOwn(expected.template, name)) rows.push({ name, from: "agent", state: "ok", canRestore: false, update: null });
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

export type AgentSkillsView = {
  /** Saving a skill the agent wrote: whether this person may ask, and the request or draft that waits. Null for a member. */
  capture?: import("./skill-capture.schema").SkillCaptureView | null;
  vmId: string;
  canManage: boolean;
  /** `off`: the agent is not running. `old`: its software is older than the Skills tab. `unreachable`: it did not answer. */
  status: "ok" | "off" | "old" | "unreachable";
  groups: Array<{ id: SkillGroupId; skills: SkillRow[] }>;
  truncated: boolean;
  /** The sets of shared notes on this agent. Null: its software does not report them yet. */
  notes: NotesRow[] | null;
};

/**
 * What the console itself knows should be in an agent's managed folder, as name -> content hash:
 * our skills as this ControlClaw ships them, and the skills the template this agent has carries.
 */
/** What an update of a skill or a set on one agent would do: from the version it has to the current one. */
export type SkillUpdate = { skillId: string; has: number | null; latest: number };

export type ExpectedSkills = {
  controlclaw: Readonly<Record<string, string>>;
  organization: Readonly<Record<string, string>>;
  /**
   * The skills the console installed on this agent from the organization's directory: the hash the
   * folder should have, and every hash that skill has had. A folder that is an earlier version of
   * the skill is not one the agent changed.
   */
  directory?: Readonly<Record<string, { hash: string; known: readonly string[]; settingsWaiting?: boolean; update?: SkillUpdate | null; deleted?: boolean }>>;
};
const fromDirectory = (expected: ExpectedSkills, name: string) => (expected.directory && Object.hasOwn(expected.directory, name) ? expected.directory[name] : undefined);

const expectedHash = (known: Readonly<Record<string, string>>, name: string): string | undefined => (Object.hasOwn(known, name) ? known[name] : undefined);

/**
 * The group a skill is listed in. A managed skill is ours, or the organization's, by its name;
 * whether its files are still the ones the console expects is `changed`.
 */
export function groupOf(skill: ReportedSkill, expected: ExpectedSkills): SkillGroupId {
  if (skill.where === "openclaw") return "openclaw";
  if (skill.where !== "managed") return "agent";
  if (expectedHash(expected.controlclaw, skill.name)) return "controlclaw";
  return expectedHash(expected.organization, skill.name) || fromDirectory(expected, skill.name) ? "organization" : "agent";
}

export function skillRow(skill: ReportedSkill, expected: ExpectedSkills): SkillRow {
  // Ours first, whatever else claims the name; then what the directory installed; then the template's.
  const ours = skill.where === "managed" ? expectedHash(expected.controlclaw, skill.name) : undefined;
  const directory = skill.where === "managed" && !ours ? fromDirectory(expected, skill.name) : undefined;
  const known = ours ?? directory?.hash ?? (skill.where === "managed" ? expectedHash(expected.organization, skill.name) : undefined);
  const earlier = !!directory && typeof skill.currentHash === "string" && directory.known.includes(skill.currentHash);
  return {
    key: `${skill.where}:${skill.name}`,
    name: skill.name,
    where: skill.where,
    enabled: skill.enabled,
    state: skill.hidden ? "hidden" : !skill.enabled ? "off" : skill.eligible ? "ready" : "not-ready",
    missing: skill.missing,
    // Compared with what the console expects, never with what the agent says was installed. A hash
    // the agent did not send, or could not compute, is not the expected one either.
    changed: known !== undefined && skill.currentHash !== known && !earlier,
    removable: !!directory,
    canRestore: !!directory && !directory.deleted && skill.currentHash !== directory.hash && !earlier,
    update: directory?.deleted ? null : (directory?.update ?? null),
    deleted: directory?.deleted === true,
    savable: skill.where === "workspace" && skill.own === true && !ours && !directory && known === undefined,
    settingsWaiting: directory?.settingsWaiting === true,
  };
}

export function groupSkills(skills: ReportedSkill[], expected: ExpectedSkills): AgentSkillsView["groups"] {
  return SKILL_GROUPS.map((id) => ({
    id,
    skills: skills
      .filter((s) => groupOf(s, expected) === id)
      .map((s) => skillRow(s, expected))
      .sort((a, b) => a.name.localeCompare(b.name) || a.where.localeCompare(b.where)),
  }));
}

export const agentNotesInputSchema = z.object({ vmId: z.string().min(1).max(64), name: notesNameSchema });
export const skillsVmSchema = z.object({ vmId: z.string().min(1).max(64) });
export const setSkillEnabledSchema = z.object({ vmId: z.string().min(1).max(64), name: skillNameSchema, enabled: z.boolean() });
export type SetSkillEnabledInput = z.infer<typeof setSkillEnabledSchema>;
