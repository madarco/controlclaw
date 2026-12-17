/** What a skill is called and who it is from. No imports: the schema and the console use this too. */

/** A skill's name: its folder under `~/.openclaw/skills` and its key in `skills.entries`. */
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * The skills every agent gets from ControlClaw (`packages/skills`, whose test keeps this list
 * equal to its folders). A template cannot install a skill under one of these names: the agent's
 * Update would put ours back, and the next run would replace it again.
 */
export const BUILTIN_SKILL_NAMES: readonly string[] = [
  "agentmail",
  "apify-scraping",
  "brain-are-we-dying",
  "brain-deep-person-brief",
  "brain-learn-how-i-talk",
  "brain-meeting-notes",
  "brain-team-standup",
  "controlclaw",
  "google-account",
];

/** Where a template keeps a skill it carries: the one place the checks, the limits and the notice look. */
export const carriedSkillFolder = (name: string) => `files/skills/${name}`;
/** Where a template keeps a set of shared notes it carries. */
export const carriedNotesFolder = (set: string) => `files/notes/${set}`;

/** Who an installed skill is from: ControlClaw, the organization's list, or a folder carried in a template. */
export const SKILL_SOURCES = ["controlclaw", "organization", "template"] as const;
export type SkillSource = (typeof SKILL_SOURCES)[number];

/**
 * How large a skill may be (decided 2026-10-12, docs/plans/skills-directory.md, "Decisions"). The
 * one place these numbers are: every check and every message reads them from here.
 *
 * A skill carried in one of an organization's own templates is also inside that template's limits
 * (`BUNDLE_LIMITS`: 40 files, 64 KB a file, 256 KB in all, text only), which are smaller.
 */
export const SKILL_LIMITS = { files: 100, fileBytes: 256 * 1024, totalBytes: 1_000_000 } as const;

const size = (bytes: number) => (bytes >= 1_000_000 ? `${bytes / 1_000_000} MB` : `${Math.round(bytes / 1024)} KB`);
/** The limits in words, for a message: "at most 100 files, 256 KB a file and 1 MB in all". */
export const SKILL_LIMITS_TEXT = `at most ${SKILL_LIMITS.files} files, ${size(SKILL_LIMITS.fileBytes)} a file and ${size(SKILL_LIMITS.totalBytes)} in all`;

/**
 * The skills directory (docs/plans/skills-directory.md, step 2): how many skills an organization
 * keeps, how many versions of one, and how large an upload may be. With `SKILL_LIMITS`, the one
 * place these numbers are.
 */
export const SKILL_DIRECTORY_LIMITS = {
  skills: 200,
  versions: 50,
  uploadBytes: 2 * 1024 * 1024,
  /** Everything an organization's skills take, every kept version counted. */
  storedBytes: 100_000_000,
  /** Checks, uploads and saves an organization may make in a minute, together. */
  callsPerMinute: 30,
  /** Skills every new agent of an organization can start with. */
  defaults: 20,
} as const;

/** The file beside `SKILL.md` that holds a directory skill's setup: settings steps and to-dos. */
export const SKILL_SETUP_FILE = "controlclaw.yaml";

/**
 * Shared notes (docs/plans/shared-notes.md): how large a notes set may be, and how many an
 * organization keeps. No limit by plan. What notes take is counted in the organization's
 * `SKILL_DIRECTORY_LIMITS.storedBytes`, with its skills.
 */
export const NOTES_LIMITS = {
  files: 200,
  fileBytes: 256 * 1024,
  totalBytes: 2_000_000,
  /** The one file of a set that is in every conversation: the budget OpenClaw gives `USER.md`. */
  alwaysChars: 4000,
  /** Sets an organization keeps. */
  sets: 50,
  /** Sets every new agent of an organization can start with. */
  defaults: 10,
} as const;
/** The limits in words, for a message. */
export const NOTES_LIMITS_TEXT = `at most ${NOTES_LIMITS.files} files, ${size(NOTES_LIMITS.fileBytes)} a file and ${size(NOTES_LIMITS.totalBytes)} in all`;
