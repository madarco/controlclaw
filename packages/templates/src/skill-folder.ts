import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { NOTES_LIMITS, NOTES_LIMITS_TEXT } from "./skill-names";
import { parseSkillRecord, SKILL_LIMITS, SKILL_LIMITS_TEXT, SKILL_RECORD, skillFromFiles, type ListedFiles, type SkillFile, type SkillFolder, type SkillRecord } from "./skill-files";

export * from "./skill-files";

/** A skill folder on disk (`skill-files.ts` is the part that reads nothing): reading one, and the install record. */

class TooBig extends Error {}

/**
 * Every file under a folder, sorted by path, with nothing left out. A link, or anything that is not
 * a file or a folder, is a problem: a skill holds only its own files. Stops at a folder that is
 * plainly too large to be a skill.
 */
export function listFolder(dir: string, notes = false): { files: SkillFile[] } | { problems: string[] } {
  // A set of shared notes may be larger than a skill: the same walk, with a set's limits.
  const limits = notes ? NOTES_LIMITS : SKILL_LIMITS;
  const files: SkillFile[] = [];
  const problems: string[] = [];
  let bytes = 0;
  const walk = (folder: string, prefix: string): void => {
    for (const name of readdirSync(folder).sort()) {
      const path = join(folder, name);
      const relative = `${prefix}${name}`;
      const stat = lstatSync(path);
      if (stat.isDirectory()) walk(path, `${relative}/`);
      else if (!stat.isFile()) problems.push(`${relative} is ${stat.isSymbolicLink() ? "a link" : "not a file"}. A skill holds only files and folders`);
      else {
        bytes += stat.size;
        // With room for what an installed folder holds besides the skill.
        if (files.length >= limits.files + 8 || stat.size > limits.fileBytes || bytes > limits.totalBytes + 65_536) throw new TooBig();
        files.push({ path: relative, content: readFileSync(path), executable: (stat.mode & 0o111) !== 0 });
      }
    }
  };
  try {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return { problems: ["it is not a folder"] };
    walk(dir, "");
  } catch (error) {
    if (!(error instanceof TooBig)) throw error;
    return { problems: [notes ? `it is too big: a set of notes is ${NOTES_LIMITS_TEXT}` : `it is too big: a skill is ${SKILL_LIMITS_TEXT}`] };
  }
  return problems.length ? { problems } : { files };
}

/** `TemplateSource.list` for a folder on disk: the files under `relative`, which must be a folder inside `dir`, also through links. */
export function listInFolder(dir: string, relative: string, notes = false): ListedFiles {
  const path = resolve(dir, relative);
  if (!existsSync(path) || !lstatSync(path).isDirectory() || !realpathSync(path).startsWith(realpathSync(dir) + sep)) return null;
  return listFolder(path, notes);
}

/** A skill folder read from disk, or the problems that make it not one. `installed`: see `skillFromFiles`. */
export function readSkillFolder(dir: string, options: { installed?: boolean } = {}): SkillFolder | { problems: string[] } {
  const listed = listFolder(dir);
  return "problems" in listed ? listed : skillFromFiles(listed.files, options);
}

/** The hash of an installed skill folder, or null when it cannot be read as one. */
export function skillHash(dir: string): string | null {
  try {
    const folder = readSkillFolder(dir, { installed: true });
    return "hash" in folder ? folder.hash : null;
  } catch {
    return null;
  }
}

/** The install record of a skill folder, or null when there is none or it is not one we wrote. */
export function readSkillRecord(dir: string): SkillRecord | null {
  try {
    return parseSkillRecord(JSON.parse(readFileSync(join(dir, SKILL_RECORD), "utf8")));
  } catch {
    return null;
  }
}

export function writeSkillRecord(dir: string, record: SkillRecord): void {
  const path = join(dir, SKILL_RECORD);
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o644 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

