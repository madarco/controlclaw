import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileInFolder } from "../load.js";
import { workspacePathProblem } from "../schema.js";
import { EXIT_INTERRUPTED, EXIT_NOT_FOUND, EXIT_NOT_RUNNABLE, EXIT_TIMEOUT, fillVars, lastLine, logOutput, StepFailure, type Context, type Kind } from "./types.js";

type Places = Pick<Context, "home" | "workspace">;

/** A step's target as a path on the box: always inside the agent's workspace. The schema refuses anything else. */
export function targetPath(path: string, ctx: Places): string {
  const problem = workspacePathProblem(path);
  if (problem) throw new StepFailure(`${path} ${problem}`);
  return join(ctx.workspace, path);
}

/** The path with every link on the way followed, also for a file that is not there yet. */
function real(path: string): string {
  let existing = path;
  const rest: string[] = [];
  while (!existsSync(existing) && dirname(existing) !== existing) {
    rest.unshift(basename(existing));
    existing = dirname(existing);
  }
  return join(realpathSync(existing), ...rest);
}

const inside = (path: string, folder: string) => path.startsWith(folder + sep);

/**
 * Where a step really writes: the target with links followed (a file that is a link stays a link,
 * and a link whose target is gone gets its target made). The schema has already refused everything
 * but a plain path in the workspace by name; this refuses it when a link, the file itself or a
 * folder on the way, leads out of the workspace.
 */
function writable(path: string, ctx: Places): string {
  const named = targetPath(path, ctx);
  let target = named;
  if (lstatSync(named, { throwIfNoEntry: false })?.isSymbolicLink()) target = existsSync(named) ? realpathSync(named) : resolve(dirname(named), readlinkSync(named));
  target = real(target);
  if (!inside(target, real(ctx.workspace))) throw new StepFailure(`${path} leads outside the agent's workspace, which a file or line step cannot write`);
  if (statSync(target, { throwIfNoEntry: false })?.isDirectory()) throw new StepFailure(`${path} is a folder, not a file`);
  return target;
}

function source(dir: string, relative: string): string {
  const path = fileInFolder(dir, relative);
  if (!path) throw new StepFailure(`${relative} is not a file in the template folder`);
  return path;
}

/** Written next to the target and moved into place, so a reader never sees half a file. */
function writeAtomic(path: string, content: Buffer | string, mode: number | undefined): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, content, { mode: mode ?? 0o644 });
    chmodSync(tmp, mode ?? (existsSync(path) ? statSync(path).mode & 0o777 : 0o644));
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

const executable = (path: string) => (statSync(path).mode & 0o111) !== 0;

/** The mode the target should have: the step's, or the source's executable bit on an ordinary file. */
function wantedMode(spec: { mode?: string }, from: string): number | undefined {
  if (spec.mode) return parseInt(spec.mode, 8);
  return executable(from) ? 0o755 : undefined;
}

/** What the target should hold: the source, with the agent's note and name filled in when the step asks. */
function content(spec: { fill: boolean }, from: string, ctx: Pick<Context, "vars">): Buffer {
  const source = readFileSync(from);
  return spec.fill ? Buffer.from(fillVars(source.toString("utf8"), ctx.vars)) : source;
}

export const file: Kind<"file"> = {
  async diff(step, ctx) {
    const path = writable(step.spec.path, ctx);
    if (!existsSync(path)) return { holds: false, message: `${step.spec.path} is missing` };
    if (step.spec.ifMissing) return { holds: true, message: `${step.spec.path} is there (written only if missing)` };
    const from = source(step.dir, step.spec.from);
    if (!readFileSync(path).equals(content(step.spec, from, ctx))) return { holds: false, message: `${step.spec.path} differs from ${step.spec.from}` };
    const mode = wantedMode(step.spec, from);
    const has = statSync(path).mode & 0o777;
    if (step.spec.mode && has !== mode) return { holds: false, message: `${step.spec.path} has mode ${has.toString(8)}, wanted ${step.spec.mode}` };
    if (!step.spec.mode && mode !== undefined && !executable(path)) return { holds: false, message: `${step.spec.path} cannot be run, and ${step.spec.from} can` };
    return { holds: true, message: `${step.spec.path} is the same as ${step.spec.from}` };
  },
  async apply(step, ctx) {
    const from = source(step.dir, step.spec.from);
    writeAtomic(writable(step.spec.path, ctx), content(step.spec, from, ctx), wantedMode(step.spec, from));
  },
};

export const line: Kind<"line"> = {
  async diff(step, ctx) {
    const path = writable(step.spec.file, ctx);
    if (!existsSync(path)) return { holds: false, message: `${step.spec.file} is missing` };
    const match = new RegExp(step.spec.match);
    const matching = readFileSync(path, "utf8").split(/\r?\n/).filter((l) => match.test(l));
    if (!matching.length) return { holds: false, message: `${step.spec.file} has no line like ${step.spec.match}` };
    const other = matching.find((l) => l !== step.spec.line);
    return other === undefined ? { holds: true, message: `${step.spec.file} has the line` } : { holds: false, message: `${step.spec.file} has another line like ${step.spec.match}` };
  },
  async apply(step, ctx) {
    const path = writable(step.spec.file, ctx);
    const match = new RegExp(step.spec.match);
    const lines = (existsSync(path) ? readFileSync(path, "utf8") : "").split("\n");
    // Every line that matches is corrected; with none, the line is added at the end.
    let found = false;
    const next = lines.map((l) => {
      if (!match.test(l.replace(/\r$/, ""))) return l;
      found = true;
      return step.spec.line;
    });
    if (!found) {
      if (next[next.length - 1] === "") next.splice(next.length - 1, 0, step.spec.line);
      else next.push(step.spec.line, "");
    }
    writeAtomic(path, next.join("\n"), undefined);
  },
};

async function script(relative: string, step: { dir: string; spec: { timeout: number } }, ctx: Context) {
  const path = source(step.dir, relative);
  // A script with the executable bit runs by its own first line; any other is a bash script.
  const direct = executable(path);
  const result = await ctx.exec(direct ? path : "/bin/bash", direct ? [] : [path], {
    timeoutMs: step.spec.timeout * 1000,
    cwd: step.dir,
    env: { ...ctx.env, CC_TEMPLATE_DIR: step.dir, CC_WORKSPACE: ctx.workspace, CC_AGENT_NOTE: ctx.vars.note, CC_AGENT_NAME: ctx.vars.name, CC_AGENT_TIMEZONE: ctx.vars.timeZone },
  });
  logOutput(ctx, result);
  return result;
}

/** A script that was stopped or could not start has not answered: that is a failure, not "no". */
const DID_NOT_RUN = new Set([EXIT_TIMEOUT, EXIT_NOT_RUNNABLE, EXIT_NOT_FOUND, EXIT_INTERRUPTED]);

export const run: Kind<"run"> = {
  async diff(step, ctx) {
    const result = await script(step.spec.verify, step, ctx);
    if (DID_NOT_RUN.has(result.code)) throw new StepFailure(`${step.spec.verify} did not run to an answer: ${lastLine(result)}`);
    return result.code === 0 ? { holds: true, message: `${step.spec.verify} passed` } : { holds: false, message: `${step.spec.verify} did not pass: ${lastLine(result)}` };
  },
  async apply(step, ctx) {
    const result = await script(step.spec.apply, step, ctx);
    if (result.code !== 0) throw new StepFailure(`${step.spec.apply} failed: ${lastLine(result)}`);
  },
};
