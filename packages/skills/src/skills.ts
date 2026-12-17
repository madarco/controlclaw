import { readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readSkillFolder, SKILL_NAME, skillNameOf, skillSecrets, type SkillFolder } from "@controlclaw/templates/skill-folder";

/** `packages/skills`: every folder with a name a skill can have is one. */
export const SKILLS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NOT_SKILLS = new Set(["src", "node_modules"]);
/**
 * Skills for the standalone firewall's users (exported to the public repo), not for our agents:
 * never staged into the role, and not in the console's list of ours.
 */
export const STANDALONE_SKILLS: ReadonlySet<string> = new Set(["controlclaw-connect"]);

function folders(root: string): string[] {
  return readdirSync(root)
    .filter((name) => !NOT_SKILLS.has(name) && SKILL_NAME.test(name) && statSync(join(root, name)).isDirectory())
    .sort();
}

/** The skills every agent gets. */
export function skillNames(root = SKILLS_ROOT): string[] {
  return folders(root).filter((name) => !STANDALONE_SKILLS.has(name));
}

export function standaloneSkillNames(root = SKILLS_ROOT): string[] {
  return folders(root).filter((name) => STANDALONE_SKILLS.has(name));
}

/** One of our skills, read and checked the way a skill carried in a template is. */
export function readSkill(name: string, root = SKILLS_ROOT): SkillFolder | { problems: string[] } {
  const folder = readSkillFolder(join(root, name));
  if ("problems" in folder) return folder;
  const problems = skillSecrets(folder.files).map((p) => `${p}. A skill holds no secrets`);
  const named = skillNameOf(folder.files.find((f) => f.path === "SKILL.md")?.content.toString("utf8") ?? "");
  if ("problem" in named) problems.push(`SKILL.md ${named.problem}`);
  else if (named.name !== name) problems.push(`SKILL.md is named ${named.name}, and the folder is ${name}`);
  return problems.length ? { problems } : folder;
}
