import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import { secretInText, tokenShapeIn } from "./secrets";
import { SKILL_LIMITS, SKILL_LIMITS_TEXT, SKILL_SOURCES, type SkillSource } from "./skill-names";

export { SKILL_LIMITS, SKILL_LIMITS_TEXT, SKILL_NAME, SKILL_SOURCES, type SkillSource } from "./skill-names";

/**
 * A skill as its files (docs/plans/skills-directory.md): a `SKILL.md` plus scripts and reference
 * files, as OpenClaw reads it. Everything here works on files already read, from a folder on a box
 * or from a template the console holds in memory, and reads nothing from disk: `skill-folder.ts`
 * does that. The console imports this file through `load.ts`, so its relative imports have no
 * extension.
 */

/** The install record, beside `SKILL.md`. */
export const SKILL_RECORD = ".controlclaw.json";
/** What is in an installed folder and is not the skill: our record, and OpenClaw's own (`source-origin.json`). */
export const SKILL_NOT_CONTENT: ReadonlySet<string> = new Set([SKILL_RECORD, ".openclaw"]);

export type SkillRecord = {
  /** Who the skill is from: ControlClaw, the organization's list, or a folder carried in a template. */
  source: SkillSource;
  id: string;
  version: string | null;
  /** The hash of the folder as it was installed. */
  installedHash: string;
  installedAt: string;
};

/** One file of a skill; `path` is relative to the skill's folder, with `/`. */
export type SkillFile = { path: string; content: Buffer; executable: boolean };
export type SkillFolder = { files: SkillFile[]; hash: string };

/** Changes when a file's path, content or executable bit does. */
export function hashSkillFiles(files: SkillFile[]): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${file.path}\0${file.executable ? "x" : "-"}\0${file.content.length}\0`);
    hash.update(file.content);
  }
  return hash.digest("hex");
}

/** The `name` in the front matter of a `SKILL.md`, which is the name OpenClaw knows the skill by. */
export function skillNameIn(skillMd: string): string | null {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd)?.[1];
  const name = front?.split(/\r?\n/).map((line) => /^name:\s*(.+?)\s*$/.exec(line)?.[1]).find(Boolean);
  return name ? name.replace(/^(["'])(.*)\1$/, "$2") : null;
}

/**
 * The one name a `SKILL.md` gives its skill, or why it gives none that can be relied on. Stricter
 * than `skillNameIn`: a front matter with two `name` keys, or a quoted one, could be read as one
 * name here and as another by OpenClaw, so a skill checked as `house-style` could register as
 * `agentmail`. Front matter that is YAML is read as YAML (a key given twice is not YAML). Front
 * matter that is not ("description: Use when: …" is common) is read by line, and then every line
 * that could be a name key counts, at any depth.
 */
export function skillNameOf(skillMd: string): { name: string } | { problem: string } {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd)?.[1];
  const none = 'has no name. It starts with a front matter block: "---", "name: my-skill", "description: …", "---"';
  if (front === undefined) return { problem: none };
  const lines = front.split(/\r?\n/);
  const keys = lines.filter((line) => /^\s*(["']?)name\1\s*:/.test(line));
  const plain = lines.map((line) => /^name:\s*(.+?)\s*$/.exec(line)?.[1]).filter((value): value is string => !!value);
  let parsed: unknown;
  let yaml = true;
  try {
    parsed = parseYaml(front);
  } catch {
    yaml = false;
  }
  if (yaml) {
    const name = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as { name?: unknown }).name : undefined;
    if (name === undefined) return { problem: none };
    if (typeof name !== "string" || !name.trim()) return { problem: "has a name that is not text" };
    // What YAML reads and what a reader that goes line by line finds must be the same one name.
    const byLine = plain.map((value) => value.replace(/^(["'])(.*)\1$/, "$2"));
    if (byLine.length !== 1 || byLine[0] !== name) return { problem: 'must give its name once, on a line of its own at the top level of the front matter: "name: my-skill"' };
    return { name };
  }
  if (keys.length > 1) return { problem: "gives a name more than once in its front matter. Give it once" };
  if (keys.length === 1 && plain.length !== 1) return { problem: 'must give its name as "name: my-skill", with no quotes around the word name and nothing before it' };
  return plain.length === 1 ? { name: plain[0]!.replace(/^(["'])(.*)\1$/, "$2") } : { problem: none };
}

/**
 * Where a skill holds a secret, as `path, line N`: the check a template's own files get, on every
 * line. A value under a key that names a credential counts, and so does anything with a token's shape.
 */
export function skillSecrets(files: SkillFile[]): string[] {
  return files.flatMap((file) => {
    // A file that is not text cannot be read line by line: it is searched for the shapes a key has.
    if (!isTextFile(file.content)) {
      const shape = tokenShapeIn(file.content.toString("latin1"));
      return shape ? [`${file.path} has ${shape} in it`] : [];
    }
    return file.content
      .toString("utf8")
      .split("\n")
      .flatMap((line, index) => {
        const found = secretInText(line);
        return found ? [`${file.path} has ${found} on line ${index + 1}`] : [];
      })
      .slice(0, 5);
  });
}

/** Whether a file is text: valid UTF-8 with no NUL in it. Anything else is kept as bytes and never shown as text. */
export function isTextFile(content: Buffer): boolean {
  return !content.includes(0) && Buffer.from(content.toString("utf8"), "utf8").equals(content);
}

/** The files of a skill that can be run: the ones marked so, and the ones that start with `#!`. */
export function skillScripts(files: SkillFile[]): string[] {
  return files.filter((file) => file.executable || file.content.subarray(0, 2).toString("latin1") === "#!").map((file) => file.path);
}

/** Whether files of these sizes are more than a skill may be: too many, one too large, or too large together. */
export function skillTooBig(sizes: number[]): boolean {
  return sizes.length > SKILL_LIMITS.files || sizes.some((bytes) => bytes > SKILL_LIMITS.fileBytes) || sizes.reduce((sum, bytes) => sum + bytes, 0) > SKILL_LIMITS.totalBytes;
}

/**
 * Whether these files are a skill: a `SKILL.md`, within the limits. `installed` is for a folder on
 * an agent, where our record and OpenClaw's own are there and are not part of the skill. A folder
 * that is about to be installed may not hold either: they would reach OpenClaw unchecked and unhashed.
 */
export function skillFromFiles(all: SkillFile[], options: { installed?: boolean } = {}): SkillFolder | { problems: string[] } {
  const problems: string[] = [];
  const files: SkillFile[] = [];
  for (const file of all) {
    const top = file.path.split("/")[0] ?? "";
    if (!SKILL_NOT_CONTENT.has(top)) files.push(file);
    else if (!options.installed && !problems.some((p) => p.startsWith(`${top} `))) problems.push(`${top} is written when a skill is installed. A skill folder cannot bring its own`);
  }
  if (skillTooBig(files.map((f) => f.content.length))) return { problems: [`it is too big: a skill is ${SKILL_LIMITS_TEXT}`] };
  if (!files.some((f) => f.path === "SKILL.md")) problems.push("it has no SKILL.md");
  return problems.length ? { problems } : { files, hash: hashSkillFiles(files) };
}

/** The files under a folder of a template, or the reasons they cannot be read. What `TemplateSource.list` answers. */
export type ListedFiles = { files: SkillFile[] } | { problems: string[] } | null;

/**
 * A skill carried in a template, checked: a folder of the template, a real skill, named as the step
 * names it, and with no secret in any file. `listed` is `source.list(relative)`.
 */
export function carriedSkill(listed: ListedFiles, relative: string, name: string): SkillFolder | { problems: string[] } {
  if (!listed) return { problems: [`"from" names ${relative}, which is not a folder in the template`] };
  if ("problems" in listed) return { problems: listed.problems.map((p) => `${relative}: ${p}`) };
  const folder = skillFromFiles(listed.files);
  if ("problems" in folder) return { problems: folder.problems.map((p) => `${relative}: ${p}`) };
  const problems = skillSecrets(folder.files).map((p) => `${relative}/${p}. A skill holds no secrets`);
  const named = skillNameOf(folder.files.find((f) => f.path === "SKILL.md")?.content.toString("utf8") ?? "");
  if ("problem" in named) problems.push(`${relative}/SKILL.md ${named.problem}`);
  else if (named.name !== name) problems.push(`${relative}/SKILL.md is named ${named.name}, and the step installs it as ${name}. The two must be the same`);
  return problems.length ? { problems } : folder;
}

/** A record read from JSON, or null when it is not one we wrote. */
export function parseSkillRecord(raw: unknown): SkillRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.source !== "string" || !(SKILL_SOURCES as readonly string[]).includes(r.source)) return null;
  if (typeof r.id !== "string" || typeof r.installedHash !== "string" || !/^[0-9a-f]{64}$/.test(r.installedHash)) return null;
  if (r.version !== null && typeof r.version !== "string") return null;
  return { source: r.source as SkillSource, id: r.id, version: r.version, installedHash: r.installedHash, installedAt: typeof r.installedAt === "string" ? r.installedAt : "" };
}
