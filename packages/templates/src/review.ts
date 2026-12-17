import { readFileSync, statSync } from "node:fs";
import { relative, sep } from "node:path";
import { targetPath } from "./kinds/files.js";
import { fillVars, type Context } from "./kinds/types.js";
import { fileInFolder, type LoadedTemplate } from "./load.js";

/**
 * The files a template would leave alone on an agent that already has them: every `file` step with
 * `ifMissing: true`, which is how a template carries the agent's instructions (SOUL.md, AGENTS.md).
 * Applying the template keeps the agent's own text; this is what lets a person compare the two and
 * choose, on the agent's own Files page. Reads only; nothing here writes.
 */
export type ReviewFile = {
  step: string;
  title: string;
  /** Under the home folder, with `/`: the path the agent's Files page uses. */
  path: string;
  /** The template's text for the file, with the agent's note and name filled in when the step asks. */
  text: string;
  exists: boolean;
  /** When the agent's file was last written and how large it is; null when there is none. Tells an edit apart, and holds nothing of the file. */
  stamp: string | null;
};

/** A file larger than this is not text a person reviews side by side. */
const REVIEW_MAX_BYTES = 256 * 1024;

export function reviewFiles(template: LoadedTemplate, ctx: Pick<Context, "home" | "workspace" | "vars">): ReviewFile[] {
  const files: ReviewFile[] = [];
  for (const step of template.steps) {
    if (step.kind !== "file" || !step.spec.ifMissing) continue;
    const target = targetPath(step.spec.path, ctx);
    const under = relative(ctx.home, target);
    // The Files page shows the home folder. A workspace kept elsewhere is not something it can open.
    if (!under || under.startsWith("..")) continue;
    const from = fileInFolder(step.dir, step.spec.from);
    if (!from) continue;
    const source = readFileSync(from);
    if (source.byteLength > REVIEW_MAX_BYTES || source.includes(0)) continue;
    const text = step.spec.fill ? fillVars(source.toString("utf8"), ctx.vars) : source.toString("utf8");
    const stat = statSync(target, { throwIfNoEntry: false });
    files.push({
      step: step.id,
      title: step.title ?? step.id,
      path: under.split(sep).join("/"),
      text,
      exists: !!stat?.isFile(),
      stamp: stat?.isFile() ? `${stat.mtime.toISOString()}:${stat.size}` : null,
    });
  }
  return files;
}
