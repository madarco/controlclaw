import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkNotesSet } from "../notes-directory.js";
import { installedNotes, notesPlace, readNotesRecord, writeNotesRecord } from "../notes-folder.js";
import { hashSkillFiles, type SkillFile } from "../skill-files.js";
import { listInFolder } from "../skill-folder.js";
import { lastLine, logOutput, StepFailure, type Context, type Kind, type StepFor } from "./types.js";

/**
 * A set of shared notes in the agent's notes folder (`notes-folder.ts`): Markdown the agent's memory
 * search reads. The folder is root's; the step hands the files to the root helper `cc-notes`, which
 * checks them again and swaps the set in. OpenClaw picks a changed set up by itself, with no restart.
 *
 * The step replaces the set with the files it carries. It never touches the agent's own memory or
 * workspace, and it never removes a set.
 */

/** More than the helper needs at its slowest: 20 seconds for another run to end, then the copy. */
const PUT_MS = 120_000;

const place = (ctx: Context) => ctx.notes ?? notesPlace();
const filesHash = (files: SkillFile[]) => hashSkillFiles(files.map((f) => ({ ...f, executable: false })));

/** The set the step carries, read again at run time and checked by the check the console stores a set by. */
function carried(step: StepFor<"openclaw.notes">, ctx: Context) {
  const { set, from } = step.spec;
  if (!from) throw new StepFailure(`notes ${set} is one of the console's shared notes, so this step needs the console: it puts the set's files in the template when it applies it. By hand, name the folder with "from"`);
  const listed = listInFolder(step.dir, from, true);
  if (!listed) throw new StepFailure(`"from" names ${from}, which is not a folder in the template`);
  if ("problems" in listed) throw new StepFailure(listed.problems.map((p) => `${from}: ${p}`).join("; "));
  const always = ctx.notesRecord?.always ?? null;
  const checked = checkNotesSet(listed.files, always);
  if (!checked.ok) throw new StepFailure(checked.problems.join("; "));
  return { files: listed.files, hash: checked.set.hash, always };
}

export const openclawNotes: Kind<"openclaw.notes"> = {
  async diff(step, ctx) {
    const { set } = step.spec;
    const wanted = carried(step, ctx);
    const there = installedNotes(place(ctx).root, set);
    const count = `${wanted.files.length} file${wanted.files.length === 1 ? "" : "s"}`;
    if (!there) return { holds: false, message: `notes ${set} are not on this agent (${count})` };
    if (filesHash(there) !== filesHash(wanted.files)) return { holds: false, message: `notes ${set} on this agent are not the ${count} of ${step.spec.from}` };
    if (readNotesRecord(ctx.home, set)?.hash !== wanted.hash) return { holds: false, message: `notes ${set} have no record of where they are from` };
    return { holds: true, message: `notes ${set} are in place (${count})` };
  },
  async apply(step, ctx) {
    const { set } = step.spec;
    const wanted = carried(step, ctx);
    const there = installedNotes(place(ctx).root, set);
    if (!there || filesHash(there) !== filesHash(wanted.files)) {
      // Staged where the agent's user writes; the helper copies what passes its own check, as root.
      const parent = join(ctx.home, ".controlclaw");
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      const dir = mkdtempSync(join(parent, "notes-put-"));
      try {
        for (const f of wanted.files) {
          mkdirSync(dirname(join(dir, f.path)), { recursive: true });
          writeFileSync(join(dir, f.path), f.content, { mode: 0o644, flag: "wx" });
        }
        const [command = "", ...args] = place(ctx).helper;
        const result = await ctx.exec(command, [...args, "put", set, dir], { timeoutMs: PUT_MS });
        logOutput(ctx, result);
        if (result.code !== 0) throw new StepFailure(`notes ${set} could not be put in place: ${lastLine(result)}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    writeNotesRecord(ctx.home, set, {
      ...(ctx.notesRecord ? { source: "organization" as const, id: ctx.notesRecord.id, version: ctx.notesRecord.version, payload: ctx.notesRecord.payload } : { source: "template" as const, id: `${ctx.template}/${set}`, version: null, payload: null }),
      hash: wanted.hash,
      always: wanted.always,
      installedAt: new Date().toISOString(),
    });
  },
};
