import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadTemplate } from "./load.js";
import { runTemplate, type Report, type RunOptions } from "./runner.js";
import type { DirectorySkill } from "./skill-directory.js";
import type { SkillFile } from "./skill-files.js";
import { carriedSkillFolder } from "./skill-names.js";
import { payloadTemplateYaml, type SkillPayload } from "./skill-payload.js";

/**
 * Installs one skill of the console's skills directory on this agent, from a payload that was
 * parsed and checked (`skill-payload.ts`). The skill's own settings steps and the install run as a
 * template would, from a folder that is made for the run and removed afterwards; nothing of the run
 * is kept on the agent but the skill. The install record says the organization installed it.
 *
 * Throws a `TemplateError` when the folder is not a valid template after all, and whatever the disk
 * throws when the folder cannot be written. A failed step is in the report, not thrown.
 */
export async function installSkillPayload(
  parsed: { payload: SkillPayload; files: SkillFile[] },
  skill: DirectorySkill,
  run: Pick<RunOptions, "context" | "restartOpenclaw" | "redact" | "interrupted" | "skipUnconfirmed"> & { as: string; mode: "run" | "check"; /** Also over a copy that was changed on this agent (`Context.skillRecord`). */ replaceChanged?: boolean; /** Leave the skill's on/off switch as it is on this agent. */ keepSwitch?: boolean; /** A put back: only over a copy whose record names this hash (`Context.skillRecord`). */ onlyOverRecord?: string | null },
): Promise<Report> {
  const { payload, files } = parsed;
  const parent = join(run.context.home, ".controlclaw");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(parent, "skill-"));
  try {
    writeFileSync(join(dir, "template.yaml"), payloadTemplateYaml(skill, payload.skill.enabled), { mode: 0o600, flag: "wx" });
    // Only the files the check kept, as ordinary files: each path was checked, and nothing here is a link.
    const kept = new Set(skill.files.map((f) => f.path));
    for (const f of files.filter((entry) => kept.has(entry.path))) {
      const path = join(dir, carriedSkillFolder(payload.skill.name), f.path);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, f.content, { mode: f.executable ? 0o755 : 0o644, flag: "wx" });
      chmodSync(path, f.executable ? 0o755 : 0o644);
    }
    const template = { ...loadTemplate(dir), name: run.as };
    return await runTemplate(template, {
      context: { ...run.context, skillRecord: { id: payload.skill.id, version: String(payload.skill.version), ...(run.replaceChanged ? { replaceChanged: true } : {}), ...(run.keepSwitch ? { keepSwitch: true } : {}), ...(run.onlyOverRecord ? { onlyOverRecord: run.onlyOverRecord } : {}) } },
      restartOpenclaw: run.restartOpenclaw,
      redact: run.redact,
      // The run's state is for this report only: the skill is not a template the agent has.
      stateDir: join(dir, "state"),
      mode: run.mode,
      skipUnconfirmed: run.skipUnconfirmed,
      interrupted: run.interrupted,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
