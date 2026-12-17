import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolve } from "node:path";
import { BUILTIN_SKILL_NAMES } from "../skill-names.js";
import { carriedSkill, listInFolder, readSkillRecord, skillHash, skillScripts, writeSkillRecord, type SkillFile } from "../skill-folder.js";
import { cli, configGet, configWrite } from "./openclaw.js";
import { lastLine, logOutput, StepFailure, type Context, type Kind, type StepFor } from "./types.js";

/**
 * A skill in OpenClaw's managed folder, `~/.openclaw/skills/<name>` (docs/plans/skills-directory.md).
 * It is installed with OpenClaw's own `skills install`, which checks the folder, and switched on or
 * off in `skills.entries`. OpenClaw picks both up on the agent's next turn, with no restart.
 *
 * The step only adds and updates. It never writes in the agent's own `<workspace>/skills` or its
 * Workshop folder, never removes a skill, and never overwrites an installed skill whose files were
 * changed on the agent.
 */

const INSTALL_MS = 120_000;

const managedDir = (ctx: Pick<Context, "home">, name: string) => join(ctx.home, ".openclaw", "skills", name);

/** The folder the step carries, read again at run time: it may have changed since the template was loaded. */
function source(step: StepFor<"openclaw.skill">) {
  const { name, from, enabled } = step.spec;
  if (!from) {
    // Switching a skill off needs no folder. A bare name is a skill from the directory.
    if (!enabled) return null;
    throw new StepFailure(`skill ${name} is from the skills directory, so this step needs the console: it puts the skill's folder in the template when it applies it. By hand, name the folder with "from"`);
  }
  // The schema refuses this for every template; said again here, where the folder would be replaced.
  if (BUILTIN_SKILL_NAMES.includes(name)) throw new StepFailure(`skill ${name} comes with every agent. A template cannot install its own under that name`);
  const skill = carriedSkill(listInFolder(step.dir, from), from, name);
  if ("problems" in skill) throw new StepFailure(skill.problems.join("; "));
  return { ...skill, dir: resolve(step.dir, from) };
}

/** Left unset, a skill is on. */
async function enabledNow(ctx: Context, name: string): Promise<boolean> {
  return (await configGet(ctx, `skills.entries.${name}.enabled`)) !== false;
}

/**
 * The installed folder, compared with the one the step carries.
 *
 * - `missing`: not there. Installed.
 * - `same`: the same files. `record` says whether our record of it is there.
 * - `outdated`: a template installed it, it is still exactly what was installed, and the template
 *   now carries other files. Installed again.
 * - `kept`: anything else. The agent, or a person, changed the files; or the folder was never a
 *   template's (one of ControlClaw's own skills, one the directory installed, one someone put
 *   there). The step leaves it: an agent that improved a skill keeps its work, our own skills are
 *   not a template's to replace, and replacing either is a person's decision in the console.
 */
function installed(ctx: Context, name: string, hash: string): { state: "missing" | "kept" } | { state: "outdated"; changed?: boolean } | { state: "same"; record: boolean } {
  const dir = managedDir(ctx, name);
  if (!existsSync(join(dir, "SKILL.md"))) return { state: "missing" };
  const now = skillHash(dir);
  const record = readSkillRecord(dir);
  // The directory's own install does not take the same files as its own when a record says they
  // came from elsewhere (a template carried them, or they are ControlClaw's): it says "kept", so the
  // console does not count as installed, or offer to remove, a folder that is not its to remove.
  if (now === hash && ctx.skillRecord && record && record.source !== "organization") return { state: "kept" };
  // A put back is for one recorded version. Anything else in the folder now (another version, no record, someone else's) stays.
  if (ctx.skillRecord?.onlyOverRecord && (record?.source !== "organization" || record.installedHash !== ctx.skillRecord.onlyOverRecord)) return { state: "kept" };
  if (now === hash) return { state: "same", record: record?.installedHash === hash };
  // Not "the same template": an organization's template has a new id with every saved version.
  // The directory replaces an untouched copy it or a template installed; a template only a template's.
  const replaceable = ctx.skillRecord ? record?.source === "template" || record?.source === "organization" : record?.source === "template";
  if (replaceable && record?.installedHash === now) return { state: "outdated" };
  // Changed on this agent since the organization installed it. Replaced only when that was asked for by name.
  if (ctx.skillRecord?.replaceChanged && record?.source === "organization") return { state: "outdated", changed: true };
  return { state: "kept" };
}

/** `, with 2 files that can be run (scripts/a.sh, scripts/b.sh)`, so a person reading the run sees a skill brings code. */
function scriptsNote(files: SkillFile[]): string {
  const scripts = skillScripts(files);
  if (!scripts.length) return "";
  return `, with ${scripts.length === 1 ? "a file" : `${scripts.length} files`} that can be run (${scripts.slice(0, 5).join(", ")}${scripts.length > 5 ? ", ..." : ""})`;
}

export const openclawSkill: Kind<"openclaw.skill"> = {
  async diff(step, ctx) {
    const { name, from, enabled } = step.spec;
    const skill = source(step);
    const found: string[] = [];
    let kept = false;
    if (skill && from) {
      const there = installed(ctx, name, skill.hash);
      if (there.state === "missing") found.push(`skill ${name} is not installed${scriptsNote(skill.files)}`);
      if (there.state === "outdated") found.push(there.changed ? `skill ${name} was changed on this agent and is replaced by ${from}${scriptsNote(skill.files)}` : `skill ${name} is an earlier version of ${from}${scriptsNote(skill.files)}`);
      if (there.state === "same" && !there.record && !readSkillRecord(managedDir(ctx, name))) found.push(`skill ${name} has no record of where it is from`);
      kept = there.state === "kept";
    }
    // The directory's install does not switch a folder it did not install (it stays whoever's it is),
    // and not one whose switch it was told to leave.
    const leaveSwitch = !!ctx.skillRecord && (kept || ctx.skillRecord.keepSwitch === true);
    if (!leaveSwitch && (await enabledNow(ctx, name)) !== enabled) found.push(`skill ${name} is switched ${enabled ? "off" : "on"}, wanted ${enabled ? "on" : "off"}`);
    if (found.length) return { holds: false, message: found.join("; ") };
    if (kept) return { holds: true, kept: true, message: `skill ${name} was changed on this agent, kept as it is (${enabled ? "on" : "off"})` };
    return { holds: true, message: skill ? `skill ${name} is installed and ${enabled ? "on" : "off"}${scriptsNote(skill.files)}` : `skill ${name} is switched off` };
  },
  async apply(step, ctx) {
    const { name, from, enabled } = step.spec;
    const skill = source(step);
    let leaveSwitch = ctx.skillRecord?.keepSwitch === true;
    if (skill && from) {
      const there = installed(ctx, name, skill.hash);
      if (ctx.skillRecord && there.state === "kept") leaveSwitch = true;
      if (there.state === "missing" || there.state === "outdated") {
        // --force replaces the whole folder, the record with it, so the record is written after.
        // It is only used over a folder that is still exactly what was installed.
        const result = await cli(ctx, ["skills", "install", skill.dir, "--as", name, "--global", ...(there.state === "outdated" ? ["--force"] : [])], INSTALL_MS);
        logOutput(ctx, result);
        if (result.code !== 0) throw new StepFailure(`skill ${name} could not be installed: ${lastLine(result)}`);
        if (!existsSync(join(managedDir(ctx, name), "SKILL.md"))) throw new StepFailure(`OpenClaw said it installed skill ${name}, but it is not in its skills folder`);
      }
      // A record is written for what this step installed, and for the same files found with none. Never
      // over another record: files that happen to match one of ControlClaw's own stay ControlClaw's.
      if (there.state === "missing" || there.state === "outdated" || (there.state === "same" && !there.record && !readSkillRecord(managedDir(ctx, name))))
        writeSkillRecord(managedDir(ctx, name), { ...(ctx.skillRecord ? { source: "organization" as const, id: ctx.skillRecord.id, version: ctx.skillRecord.version } : { source: "template" as const, id: `${ctx.template}/${name}`, version: null }), installedHash: skill.hash, installedAt: new Date().toISOString() });
    }
    if (!leaveSwitch && (await enabledNow(ctx, name)) !== enabled) await configWrite(ctx, ["set", `skills.entries.${name}.enabled`, JSON.stringify(enabled), "--strict-json"]);
  },
};
