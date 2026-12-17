import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { loadTemplate } from "./load.js";
import type { NotesPayload } from "./notes-directory.js";
import { runTemplate, type Report, type RunOptions } from "./runner.js";
import type { SkillFile } from "./skill-files.js";
import { carriedNotesFolder } from "./skill-names.js";

/** The id of the one step a notes payload is run as. */
export const NOTES_STEP = "put-notes";

/**
 * Puts one set of the console's shared notes on this agent, from a payload that was parsed and
 * checked (`notes-directory.ts`). It runs as a template with one `openclaw.notes` step would, from a
 * folder that is made for the run and removed afterwards, so the report has the shape every other
 * report has. The agent's record of the set says the organization gave it.
 */
export async function installNotesPayload(parsed: { payload: NotesPayload; files: SkillFile[] }, run: Pick<RunOptions, "context" | "restartOpenclaw" | "redact" | "interrupted"> & { as: string; mode: "run" | "check" }): Promise<Report> {
  const { set } = parsed.payload;
  const parent = join(run.context.home, ".controlclaw");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(parent, "notes-"));
  try {
    writeFileSync(join(dir, "template.yaml"), stringify({ name: "notes", steps: [{ id: NOTES_STEP, title: `Put the notes ${set.name} in place`, "openclaw.notes": { set: set.name, from: carriedNotesFolder(set.name) } }] }), { mode: 0o600, flag: "wx" });
    for (const f of parsed.files) {
      const path = join(dir, carriedNotesFolder(set.name), f.path);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, f.content, { mode: 0o644, flag: "wx" });
    }
    const template = { ...loadTemplate(dir), name: run.as };
    return await runTemplate(template, {
      context: { ...run.context, notesRecord: { id: set.id, version: String(set.version), payload: run.as, always: set.always } },
      restartOpenclaw: run.restartOpenclaw,
      redact: run.redact,
      stateDir: join(dir, "state"),
      mode: run.mode,
      interrupted: run.interrupted,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
