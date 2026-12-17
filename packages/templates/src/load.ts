import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { parseTemplate, setProblems, TemplateError, type Step, type TemplateFile, type Todo } from "./schema";
import { tokenShapeIn } from "./secrets";
import { checkNotesSet } from "./notes-directory";
import { carriedSkill, skillScripts, type ListedFiles } from "./skill-files";
import { listInFolder } from "./skill-folder";

/** A step ready to run: where its files come from, and a hash that changes when the step does. */
export type LoadedStep = Step & {
  /** The template or bundle folder the step's files and scripts are in. */
  dir: string;
  /** The bundle the step came from; null for the template's own steps. */
  bundle: string | null;
  hash: string;
  /** An `openclaw.skill` step that carries its folder: the hash of the skill's files, every file, and the ones marked or written to be run. */
  skill?: { hash: string; files: string[]; scripts: string[] };
  /** An `openclaw.notes` step that carries its folder: the hash of the set and every file. */
  notes?: { hash: string; files: string[] };
};

export type LoadedTemplate = {
  name: string;
  description: string | null;
  dir: string;
  steps: LoadedStep[];
  /** What a person still does: the bundles' items first, then the template's own. */
  todo: Todo[];
  hash: string;
};

export const TEMPLATE_FILE = "template.yaml";

/**
 * A file named by a step, which must be inside the step's own folder. `..` is refused by the schema;
 * this also refuses a symlink that points outside.
 */
export function fileInFolder(dir: string, relative: string): string | null {
  const path = resolve(dir, relative);
  if (!existsSync(path) || !statSync(path).isFile()) return null;
  const root = realpathSync(dir);
  return realpathSync(path).startsWith(root + sep) ? path : null;
}

function filesOf(step: Step): Array<[field: string, path: string]> {
  if (step.kind === "file") return [["from", step.spec.from]];
  if (step.kind === "run") return [["apply", step.spec.apply], ["verify", step.spec.verify]];
  return [];
}

function readFolder(dir: string, label: string, problems: string[]): TemplateFile | null {
  const file = join(dir, TEMPLATE_FILE);
  if (!existsSync(file)) {
    problems.push(`${label}: no ${TEMPLATE_FILE} in ${dir}`);
    return null;
  }
  return parseTemplateText(readFileSync(file, "utf8"), label, problems);
}

/** `template.yaml` as text, parsed and validated. Its problems are added to `problems`; null when it has any. */
export function parseTemplateText(text: string, label: string, problems: string[]): TemplateFile | null {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    problems.push(`${label}: ${TEMPLATE_FILE} is not valid YAML: ${(error as Error).message.split("\n")[0]}`);
    return null;
  }
  try {
    return parseTemplate(raw);
  } catch (error) {
    if (!(error instanceof TemplateError)) throw error;
    problems.push(...error.problems.map((p) => `${label}: ${p}`));
    return null;
  }
}

/**
 * Where a template's files are read from: a folder on disk, or files held in memory (`bundle.ts`).
 * `read` gives a file a step names, or null when it is not one of the template's files.
 */
export type TemplateSource = {
  dir: string;
  name: string;
  read: (relative: string) => Buffer | null;
  /** Every file under a folder a step names (a skill), or null when it is not a folder of the template. */
  list: (relative: string, notes?: boolean) => ListedFiles;
};

export function folderSource(dir: string): TemplateSource {
  return {
    dir,
    name: basename(dir),
    read: (relative) => {
      const path = fileInFolder(dir, relative);
      // Not for the console's bundler to follow: the folder is only known at run time, on an agent or
      // in a script. The console reads templates from memory (`bundle.ts`) and the generated JSON, so
      // tracing this pulled the whole app into its server output.
      return path ? readFileSync(/*turbopackIgnore: true*/ path) : null;
    },
    list: (relative, notes) => listInFolder(dir, relative, notes),
  };
}

/** A folder's steps, ready to run. A file a step names that is not in the folder is a problem. */
export function stepsOf(source: TemplateSource, file: TemplateFile, bundle: string | null, label: string, problems: string[]): LoadedStep[] {
  const folder = source.dir;
  return file.steps.map((step) => {
    const hash = createHash("sha256").update(JSON.stringify([step.kind, step.spec, step.restart]));
    for (const [field, relative] of filesOf(step)) {
      const content = source.read(relative);
      if (content) {
        hash.update(content);
        // A file a step copies or runs must not carry a token either.
        const line = content.toString("utf8").split("\n").findIndex((l) => tokenShapeIn(l) !== null);
        if (line >= 0) problems.push(`${label}: step "${step.id}": ${relative} has ${tokenShapeIn(content.toString("utf8").split("\n")[line] ?? "")} on line ${line + 1}. A template holds no secrets: name it in "needs"`);
      } else problems.push(`${label}: step "${step.id}": "${field}" names ${relative}, which is not a file in ${source.name}/`);
    }
    // A skill carried in the folder: every file counts in the hash, and none may hold a secret.
    let carried: LoadedStep["skill"];
    if (step.kind === "openclaw.skill" && step.spec.from) {
      const skill = carriedSkill(source.list(step.spec.from), step.spec.from, step.spec.name);
      if ("problems" in skill) problems.push(...skill.problems.map((p) => `${label}: step "${step.id}": ${p}`));
      else {
        hash.update(skill.hash);
        carried = { hash: skill.hash, files: skill.files.map((f) => f.path).sort(), scripts: skillScripts(skill.files).sort() };
      }
    }
    // A set of notes carried in the folder: Markdown only, checked as the console checks a set it stores.
    let notes: LoadedStep["notes"];
    if (step.kind === "openclaw.notes" && step.spec.from) {
      const listed = source.list(step.spec.from, true);
      if (!listed) problems.push(`${label}: step "${step.id}": "from" names ${step.spec.from}, which is not a folder in the template`);
      else if ("problems" in listed) problems.push(...listed.problems.map((p) => `${label}: step "${step.id}": ${step.spec.from}: ${p}`));
      else {
        const checked = checkNotesSet(listed.files, null);
        if (!checked.ok) problems.push(...checked.problems.map((p) => `${label}: step "${step.id}": ${p}`));
        else {
          hash.update(checked.set.hash);
          notes = { hash: checked.set.hash, files: checked.set.files.map((f) => f.path) };
        }
      }
    }
    return { ...step, id: bundle ? `${bundle}/${step.id}` : step.id, dir: folder, bundle, hash: hash.digest("hex").slice(0, 16), ...(carried ? { skill: carried } : {}), ...(notes ? { notes } : {}) };
  });
}

/** One step given on the command line (`cc-ensure`), validated like a template; its files are in `dir`. */
export function loadStep(dir: string, step: Record<string, unknown>): LoadedTemplate {
  const folder = resolve(dir);
  const file = parseTemplate({ name: "ensure", steps: [{ id: "ensure", ...step }] });
  const problems: string[] = [];
  const steps = stepsOf(folderSource(folder), file, null, "ensure", problems);
  if (problems.length) throw new TemplateError(problems);
  return { name: file.name, description: null, dir: folder, steps, todo: [], hash: steps[0]?.hash ?? "" };
}

/**
 * Reads a template folder and every bundle it uses, and validates all of it. Bundles are folders
 * under `bundlesRoot` (default: the folder the template folder is in), so `uses: [bundles/web-search]`
 * is `<root>/bundles/web-search/template.yaml`. Bundle steps run first, in the order listed, each
 * bundle once; their ids are `<bundle name>/<step id>`.
 */
export function loadTemplate(templateDir: string, options: { bundlesRoot?: string } = {}): LoadedTemplate {
  const dir = resolve(templateDir);
  // A template the console handed out carries the bundles it uses inside its own folder.
  const rootNamed = resolve(options.bundlesRoot ?? (existsSync(join(dir, "bundles")) ? dir : dirname(dir)));
  const root = existsSync(rootNamed) ? realpathSync(rootNamed) : rootNamed;
  const problems: string[] = [];
  const steps: LoadedStep[] = [];
  const done = new Set<string>();
  const todo: Todo[] = [];

  const add = (folder: string, file: TemplateFile, bundle: string | null, label: string) => void steps.push(...stepsOf(folderSource(folder), file, bundle, label, problems));

  const visit = (folder: string, label: string, trail: string[]): TemplateFile | null => {
    const file = readFolder(folder, label, problems);
    if (!file) return null;
    for (const use of file.uses) {
      // Through links: a bundle folder that is a link to somewhere else is outside too.
      const named = resolve(root, use);
      const bundleDir = existsSync(named) ? realpathSync(named) : named;
      if (!bundleDir.startsWith(root + sep)) {
        problems.push(`${label}: bundle ${use} is outside ${root}`);
        continue;
      }
      if (trail.includes(bundleDir)) {
        problems.push(`${label}: bundle ${use} uses itself`);
        continue;
      }
      if (done.has(bundleDir)) continue;
      done.add(bundleDir);
      const bundle = visit(bundleDir, `bundle ${use}`, [...trail, bundleDir]);
      if (bundle) {
        add(bundleDir, bundle, bundle.name, `bundle ${use}`);
        todo.push(...bundle.todo);
      }
    }
    return file;
  };

  const template = visit(dir, "template", [dir]);
  if (template) add(dir, template, null, "template");
  const ids = new Set<string>();
  for (const step of steps) {
    if (ids.has(step.id)) problems.push(`step "${step.id}": this id is used twice (two bundles with the same name)`);
    ids.add(step.id);
  }
  // With bundles, the rules for what is applied together hold for the whole set, on the agent as
  // when a template is saved: each file passed them by itself when it was read.
  if (done.size) for (const problem of setProblems(steps)) problems.push(`template with its bundles: ${problem}`);
  if (!template || problems.length) throw new TemplateError(problems);
  todo.push(...template.todo);
  const todoIds = new Set<string>();
  for (const item of todo) {
    if (todoIds.has(item.id)) problems.push(`todo "${item.id}": this id is used twice (in a bundle and in the template)`);
    todoIds.add(item.id);
  }
  if (problems.length) throw new TemplateError(problems);
  return { name: template.name, description: template.description, dir, steps, todo, hash: templateHash(steps, todo) };
}

/** Changes when a step, a file a step names, or the to-do list changes. What the runner's state file is keyed on. */
export function templateHash(steps: LoadedStep[], todo: Todo[]): string {
  return createHash("sha256").update([...steps.map((s) => `${s.id}:${s.hash}`), JSON.stringify(todo)].join("\n")).digest("hex").slice(0, 16);
}
