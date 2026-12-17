import { chmodSync, cpSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeSkillRecord } from "@controlclaw/templates/skill-folder";
import { readSkill, skillNames, SKILLS_ROOT } from "./skills.js";

/**
 * Copies every skill into the Ansible role's `openclaw-skills/` and writes its install record
 * (`scripts/deploy-skills.sh`). The record has no time in it, so staging the same skills twice
 * changes nothing in the Ansible repo.
 */
const target = process.argv[2];
if (!target) {
  console.error("usage: tsx src/stage.ts <roles/controlclaw/files/openclaw-skills>");
  process.exit(64);
}
const out = resolve(target);
const names = skillNames();
const read = names.map((name) => [name, readSkill(name)] as const);
const bad = read.flatMap(([name, skill]) => {
  if ("problems" in skill) return skill.problems.map((p) => `${name}: ${p}`);
  // The role installs every file as 0644. A file that has to be runnable would arrive unable to
  // run, and the agent would report the skill as changed. Call a script as `sh scripts/x.sh` in SKILL.md.
  return skill.files.filter((f) => f.executable).map((f) => `${name}: ${f.path} is marked as runnable, and the role installs every file as 0644. Remove the mark (chmod -x)`);
});
if (bad.length || !names.length) {
  console.error(bad.length ? bad.join("\n") : "no skills found");
  process.exit(1);
}
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const [name, skill] of read) {
  if ("problems" in skill) continue;
  const dir = join(out, name);
  for (const file of skill.files) {
    mkdirSync(join(dir, file.path, ".."), { recursive: true });
    cpSync(join(SKILLS_ROOT, name, file.path), join(dir, file.path));
    // The role installs every file as 0644, so that is what the hash on a box sees.
    chmodSync(join(dir, file.path), 0o644);
  }
  writeSkillRecord(dir, { source: "controlclaw", id: name, version: null, installedHash: skill.hash, installedAt: "" });
  console.log(`  ${name}  ${skill.files.length} file${skill.files.length === 1 ? "" : "s"}  ${skill.hash.slice(0, 12)}`);
}
