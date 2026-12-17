import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { notesHash, notesNameProblem } from "./notes-directory.js";
import type { SkillFile } from "./skill-files.js";
import { NOTES_LIMITS } from "./skill-names.js";

/**
 * Shared notes on an agent (apps/saas/docs/features/shared-notes.md): where they are, who writes
 * them, and what this agent remembers of each set.
 *
 * A set is a folder of Markdown under `/var/lib/controlclaw-notes/sets`, which is root's, in a
 * folder only root can write. The agent's
 * user reads it. The one thing that writes it is the root helper `cc-notes`, through one sudoers
 * line (the Ansible role's `shared-notes.yml`).
 *
 * The agent's user may run that helper, so the folder is protected from accidental edits and not
 * from the agent itself. Nothing is signed. The agent reports each set's hash, and the console says
 * "changed on this agent" when it is not the one it sent.
 */

export type NotesPlace = {
  /** The folder the sets are in. */
  root: string;
  /** The command that writes it, with `put <set> <folder>` or `remove <set>` added. */
  helper: string[];
};

/** Where the notes are on a real box. A test names its own folder and its own helper. */
export function notesPlace(env: NodeJS.ProcessEnv = process.env): NotesPlace {
  return { root: env.CC_NOTES_DIR ?? "/var/lib/controlclaw-notes/sets", helper: env.CC_NOTES_HELPER ? [env.CC_NOTES_HELPER] : ["sudo", "-n", "/usr/local/sbin/cc-notes"] };
}

/**
 * True on an agent whose disk is encrypted while that disk is locked. There the notes are inside
 * the encrypted part, mounted over the folder above the sets when the disk is open; the role's
 * marker says so (`shared-notes.yml`). With the marker there and no mount, the folder is an empty
 * one on the plain disk: the notes are not gone, they cannot be read, and `cc-notes` writes nothing.
 */
export function notesLocked(place: NotesPlace = notesPlace(), env: NodeJS.ProcessEnv = process.env): boolean {
  const marker = env.CC_NOTES_IN_CONTAINER ?? "/etc/controlclaw/notes-in-container";
  if (!lstatSync(marker, { throwIfNoEntry: false })) return false;
  const base = dirname(place.root);
  try {
    // A folder that is a mount is on another device than the folder it is in.
    return statSync(base).dev === statSync(dirname(base)).dev;
  } catch {
    return true;
  }
}

/**
 * What the agent keeps about a set it was given, in its own home (`~/.controlclaw/notes/<set>.json`):
 * where the set came from and the hash it had then. The notes folder itself holds nothing but notes.
 */
export type NotesRecord = {
  source: "organization" | "template";
  /** The set's id in the console, or `<template>/<set>` for one a template carried. */
  id: string;
  version: string | null;
  /** The console's id for the version (`snt-…`), which the agent can ask for again to put the set back. */
  payload: string | null;
  /** The hash of the set as it was put: its files and which one is always loaded. */
  hash: string;
  always: string | null;
  installedAt: string;
};

const recordPath = (home: string, set: string) => join(home, ".controlclaw", "notes", `${set}.json`);

export function readNotesRecord(home: string, set: string): NotesRecord | null {
  // The name is part of a path: only a set's name is one.
  if (notesNameProblem(set)) return null;
  try {
    const r = JSON.parse(readFileSync(recordPath(home, set), "utf8")) as Partial<NotesRecord> | null;
    if (!r || (r.source !== "organization" && r.source !== "template") || typeof r.id !== "string" || typeof r.hash !== "string" || !/^[0-9a-f]{64}$/.test(r.hash)) return null;
    return { source: r.source, id: r.id, version: typeof r.version === "string" ? r.version : null, payload: typeof r.payload === "string" ? r.payload : null, hash: r.hash, always: typeof r.always === "string" ? r.always : null, installedAt: typeof r.installedAt === "string" ? r.installedAt : "" };
  } catch {
    return null;
  }
}

export function writeNotesRecord(home: string, set: string, record: NotesRecord): void {
  if (notesNameProblem(set)) throw new Error("not a set's name");
  mkdirSync(join(home, ".controlclaw", "notes"), { recursive: true, mode: 0o700 });
  writeFileSync(recordPath(home, set), JSON.stringify(record), { mode: 0o600 });
}

export function removeNotesRecord(home: string, set: string): void {
  if (notesNameProblem(set)) return;
  rmSync(recordPath(home, set), { force: true });
}

/** The files of a set as they are on this agent, or null when the set is not there or is not a readable set of files. */
export function installedNotes(root: string, set: string): SkillFile[] | null {
  if (notesNameProblem(set)) return null;
  const files: SkillFile[] = [];
  let bytes = 0;
  const walk = (folder: string, prefix: string): boolean => {
    for (const name of readdirSync(folder).sort()) {
      const path = join(folder, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        if (!walk(path, `${prefix}${name}/`)) return false;
      } else if (!stat.isFile()) return false;
      else {
        bytes += stat.size;
        if (files.length >= NOTES_LIMITS.files || stat.size > NOTES_LIMITS.fileBytes || bytes > NOTES_LIMITS.totalBytes) return false;
        files.push({ path: `${prefix}${name}`, content: readFileSync(path), executable: false });
      }
    }
    return true;
  };
  try {
    const dir = join(root, set);
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
    return walk(dir, "") ? files : null;
  } catch {
    return null;
  }
}

/** The most sets an agent holds: the cap `cc-notes` itself keeps. */
export const NOTES_ON_AGENT = 60;

/** The names of the sets in the notes folder, sorted. */
export function notesSets(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !notesNameProblem(e.name)).map((e) => e.name).sort().slice(0, NOTES_ON_AGENT);
  } catch {
    return [];
  }
}

/**
 * What a set's folder looks like without reading a file: every entry's path, inode, size and
 * change time. The files are root's, so the agent's user cannot set a change time back; a set
 * whose files changed has another signature. Null when the folder is not a readable set.
 */
function signature(root: string, set: string): string | null {
  const parts: string[] = [];
  let count = 0;
  const walk = (folder: string, prefix: string): boolean => {
    for (const name of readdirSync(folder).sort()) {
      const path = join(folder, name);
      const stat = lstatSync(path, { bigint: true });
      if (stat.isDirectory()) {
        if (!walk(path, `${prefix}${name}/`)) return false;
      } else if (!stat.isFile() || ++count > NOTES_LIMITS.files) return false;
      else parts.push(`${prefix}${name}\0${stat.ino}\0${stat.size}\0${stat.ctimeNs}\0${stat.mtimeNs}`);
    }
    return true;
  };
  try {
    const dir = join(root, set);
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
    return walk(dir, "") ? parts.join("\n") : null;
  } catch {
    return null;
  }
}

/** The last hash worked out for each set, with the signature its folder had then. */
const hashed = new Map<string, { signature: string; hash: string | null }>();

/**
 * The hash of a set as it is on this agent. Worked out again only when the folder's signature
 * changed: a report is asked for often, and reading every file of every set each time (up to 60
 * sets of 2 MB) would hold the agent's service up for nothing.
 */
export function notesSetHash(root: string, set: string, always: string | null, read: typeof installedNotes = installedNotes): string | null {
  const now = signature(root, set);
  const key = `${root}\0${set}`;
  if (now === null) {
    hashed.delete(key);
    return null;
  }
  const kept = hashed.get(key);
  const sig = `${always ?? ""}\n${now}`;
  if (kept?.signature === sig) return kept.hash;
  const files = read(root, set);
  const hash = files ? notesHash(files, always) : null;
  hashed.set(key, { signature: sig, hash });
  return hash;
}

export type ReportedNotes = {
  name: string;
  /** The hash of the set as it is now, computed the way the console does; null when it cannot be read as a set. */
  hash: string | null;
  /** What this agent recorded when the set was put: where it is from and the hash it had. */
  source: NotesRecord["source"] | null;
  id: string | null;
  version: string | null;
  installedHash: string | null;
};

/** Every set on this agent with its hash. Names and hashes only: no file's name or text leaves the agent. */
export function reportNotes(home: string, place: NotesPlace = notesPlace(), read: typeof installedNotes = installedNotes): ReportedNotes[] {
  const names = notesSets(place.root);
  // A set that is gone is not kept in mind.
  for (const key of hashed.keys()) if (key.startsWith(`${place.root}\0`) && !names.includes(key.slice(place.root.length + 1))) hashed.delete(key);
  return names.map((name) => {
    const record = readNotesRecord(home, name);
    return { name, hash: notesSetHash(place.root, name, record?.always ?? null, read), source: record?.source ?? null, id: record?.id ?? null, version: record?.version ?? null, installedHash: record?.hash ?? null };
  });
}
