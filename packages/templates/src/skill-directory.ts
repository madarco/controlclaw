import { parse as parseYaml } from "yaml";
import { HIDDEN_CHARACTERS } from "./ids";
import { parseSkillSetup, TemplateError, type SkillSetup } from "./schema";
import { BUILTIN_SKILL_NAMES, SKILL_NAME, SKILL_SETUP_FILE } from "./skill-names";
import { isTextFile, skillFromFiles, skillNameOf, skillScripts, skillSecrets, type SkillFile } from "./skill-files";

export { isTextFile };

/**
 * A skill as the skills directory keeps it (docs/plans/skills-directory.md, step 2): the one check a
 * skill passes before the console stores it, whether it was written in the editor or came out of a
 * zip. It works on files already in memory and reads nothing from disk. The console imports this
 * file, so its relative imports have no extension.
 */

export type DirectorySkillFile = { path: string; bytes: number; binary: boolean; is: "instructions" | "setup" | "runnable" | "file" };

export type DirectorySkill = {
  /** The name in `SKILL.md`: the folder on an agent and the key in `skills.entries`. */
  name: string;
  /** For a person: the setup's title, or the name. */
  title: string;
  description: string | null;
  category: string | null;
  /** The hash an agent reports for this folder (`hashSkillFiles`). */
  hash: string;
  bytes: number;
  files: DirectorySkillFile[];
  setup: SkillSetup | null;
};

// No leading dash (a file name a command would read as an option) and no leading dot (a file a listing hides).
const SEGMENT = /^[A-Za-z0-9_](?:[A-Za-z0-9._ -]*[A-Za-z0-9._-])?$/;
const MAX_PATH = 200;
const MAX_DEPTH = 8;

/** Why a path cannot be a file of a skill, or null. Paths are relative to the skill's folder, with `/`. */
export function skillPathProblem(path: string): string | null {
  if (!path || path.length > MAX_PATH) return `${shownPath(path)}: a file's path is at most ${MAX_PATH} characters`;
  if (path.includes("\\") || path.includes("\0") || path.startsWith("/") || /^[A-Za-z]:/.test(path)) return `${shownPath(path)}: must be a plain path inside the skill, with / between its parts`;
  if (HIDDEN_CHARACTERS.test(path)) return `${shownPath(path)}: the path has a character that cannot be seen`;
  const parts = path.split("/");
  if (parts.length > MAX_DEPTH) return `${shownPath(path)}: at most ${MAX_DEPTH} folders deep`;
  if (parts.some((part) => part === "" || part === "." || part === "..")) return `${shownPath(path)}: cannot have "..", "." or an empty part in it`;
  if (parts.some((part) => part.startsWith(".") || part.startsWith("-"))) return `${shownPath(path)}: a file or folder name cannot start with a dot or a dash`;
  if (parts.some((part) => !SEGMENT.test(part))) return `${shownPath(path)}: name files with letters, digits, dots, dashes, underscores and spaces`;
  return null;
}

/** A path for a message: short, and with nothing in it that is not plain. */
const shownPath = (path: string) => JSON.stringify(path.length > 80 ? `${path.slice(0, 77)}...` : path);

/** The `description` in the front matter of a `SKILL.md`, as one line. */
function descriptionIn(skillMd: string): string | null {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd)?.[1];
  if (!front) return null;
  const clean = (text: unknown) => (typeof text === "string" && text.trim() ? text.replace(/\s+/g, " ").trim().slice(0, 300) : null);
  try {
    const parsed: unknown = parseYaml(front);
    const description = clean(typeof parsed === "object" && parsed !== null ? (parsed as { description?: unknown }).description : null);
    if (description) return description;
  } catch {
    /* read by line below */
  }
  // Front matter that is not strict YAML ("description: Use when: …") is common, and OpenClaw reads
  // it by line. So does this, the way the name is read.
  const line = front.split(/\r?\n/).map((l) => /^description:\s*(.+?)\s*$/.exec(l)?.[1]).find(Boolean);
  return clean(line?.replace(/^(["'])(.*)\1$/, "$2"));
}

/** A skill for the directory, or every reason these files are not one, in words. */
export function checkDirectorySkill(all: SkillFile[]): { ok: true; skill: DirectorySkill } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const seen = new Map<string, string>();
  for (const file of all) {
    const problem = skillPathProblem(file.path);
    if (problem) problems.push(problem);
    // Two files an agent's disk may not tell apart are refused, also when only the capitals differ.
    const key = file.path.toLowerCase();
    if (seen.has(key)) problems.push(`${shownPath(file.path)}: there are two files with this path${seen.get(key) === file.path ? "" : " (they differ only in capitals)"}`);
    seen.set(key, file.path);
  }
  // A path cannot be a file and a folder at once: such a skill could be saved and never written to a disk.
  for (const file of all) {
    const parts = file.path.toLowerCase().split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      const above = seen.get(parts.slice(0, depth).join("/"));
      if (above !== undefined) problems.push(`${shownPath(file.path)}: ${shownPath(above)} is a file, so it cannot also be a folder`);
    }
  }
  if (problems.length) return { ok: false, problems: problems.slice(0, 20) };

  const folder = skillFromFiles(all);
  if ("problems" in folder) return { ok: false, problems: folder.problems.map((p) => p[0]?.toUpperCase() + p.slice(1)) };
  const text = new Map(folder.files.filter((f) => isTextFile(f.content)).map((f) => [f.path, f.content.toString("utf8")]));

  for (const file of folder.files) {
    const content = text.get(file.path);
    if (content === undefined) {
      // A file the agent can run must be one a person can read, and one the line checks can read.
      if (file.executable || file.content.subarray(0, 2).toString("latin1") === "#!") problems.push(`${file.path} can be run and is not text (it has a byte that is not UTF-8, or a NUL). A script in a skill must be readable text`);
    } else if (HIDDEN_CHARACTERS.test(content)) problems.push(`${file.path} has a character that cannot be seen, or that changes the order text is read in`);
  }
  problems.push(...skillSecrets(folder.files).map((p) => `${p}. A skill holds no secrets: name the secret, and add it under Secrets`));

  const skillMd = text.get("SKILL.md");
  if (skillMd === undefined) problems.push("SKILL.md must be text");
  const named = skillMd === undefined ? null : skillNameOf(skillMd);
  const name = named && "name" in named ? named.name : null;
  if (named && "problem" in named) problems.push(`SKILL.md ${named.problem}`);
  else if (name && (!SKILL_NAME.test(name) || name in {})) problems.push(`SKILL.md names the skill ${shownPath(name)}. A skill's name is lowercase letters, digits and dashes, at most 64 characters`);
  else if (name && BUILTIN_SKILL_NAMES.includes(name)) problems.push(`${name} is the name of a skill that comes with every agent. Give yours another name`);

  let setup: SkillSetup | null = null;
  const setupFile = folder.files.find((f) => f.path === SKILL_SETUP_FILE);
  if (setupFile) {
    const raw = text.get(SKILL_SETUP_FILE);
    if (raw === undefined) problems.push(`${SKILL_SETUP_FILE} must be text`);
    else {
      try {
        setup = parseSkillSetup(parseYaml(raw));
      } catch (error) {
        if (error instanceof TemplateError) problems.push(...error.problems.map((p) => `${SKILL_SETUP_FILE}: ${p}`));
        else problems.push(`${SKILL_SETUP_FILE} is not valid YAML`);
      }
    }
  }
  if (problems.length || !name || skillMd === undefined) return { ok: false, problems: problems.slice(0, 40) };

  const runnable = new Set(skillScripts(folder.files));
  const files = folder.files
    .map((f): DirectorySkillFile => ({ path: f.path, bytes: f.content.length, binary: !text.has(f.path), is: f.path === "SKILL.md" ? "instructions" : f.path === SKILL_SETUP_FILE ? "setup" : runnable.has(f.path) ? "runnable" : "file" }))
    .sort((a, b) => (a.path === "SKILL.md" ? -1 : b.path === "SKILL.md" ? 1 : a.path.localeCompare(b.path)));
  return {
    ok: true,
    skill: { name, title: setup?.title ?? name, description: descriptionIn(skillMd), category: setup?.category ?? null, hash: folder.hash, bytes: files.reduce((sum, f) => sum + f.bytes, 0), files, setup },
  };
}
