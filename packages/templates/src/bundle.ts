import { createHash } from "node:crypto";
import { parseTemplateText, stepsOf, TEMPLATE_FILE, templateHash, type LoadedTemplate, type TemplateSource } from "./load";
import { mcpPlaceholders, setProblems, TemplateError } from "./schema";
import { secretInText } from "./secrets";
import { BUNDLE_LIMITS, bundlePath, HIDDEN_CHARACTERS, MCP_PLACEHOLDER } from "./summary";

/**
 * A template held as files in memory, for a template that is not a folder in the release: one an
 * organization keeps in the console. Validated here by the same schema and the same step checks as
 * a folder on a box (`load.ts`), so the console and the box cannot disagree about what is valid.
 *
 * Stricter than a folder in four ways, because these files come from outside the release:
 * - only `template.yaml`, `README.md` and files under `files/` and `scripts/`;
 * - limits on how many and how large;
 * - a bundle it uses is carried inside it, under `bundles/<name>/`, with the same rules, and uses
 *   none itself: the console puts each one there when the template is saved, so the template and
 *   every bundle it uses are one set of files with one hash;
 * - every line of every file is checked for a secret, not only the files a step names.
 *
 * This file reads nothing from disk. `bundle-folder.ts` moves a bundle to and from a folder.
 *
 * The console imports this file, `summary.ts` and what they import (`load.ts`, `schema.ts`,
 * `secrets.ts`). Its bundler does not resolve `./file.js` to `./file.ts`, so in these files the
 * relative imports are written without the extension.
 */

export type BundleFile = {
  /** Relative, with `/`: `template.yaml`, `files/SOUL.md`, `scripts/install.sh`. */
  path: string;
  /** A script that runs by its own first line. Anything else is an ordinary file. */
  executable: boolean;
  /** Text. A template has no binary files. */
  content: string;
};


const OWN = "(template\\.yaml|README\\.md|(files|scripts)\\/[A-Za-z0-9._-]+(\\/[A-Za-z0-9._-]+)*)";
const PATH = new RegExp(`^(bundles\\/[a-z0-9][a-z0-9-]*\\/)?${OWN}$`);
/** A bundle a template uses, as `uses` names it and as the folder it is carried in: `bundles/web-search`. */
export const USED_BUNDLE = /^bundles\/([a-z0-9][a-z0-9-]{0,62})$/;
/** The folder of a template's files that a bundle it uses is carried in. */
export const bundleFolder = (name: string) => `bundles/${name}`;
/** The bundle a file belongs to, by its path; null for a file of the template itself. */
export const bundleOfPath = (path: string) => /^bundles\/([^/]+)\//.exec(path)?.[1] ?? null;
const bytes = (text: string) => Buffer.byteLength(text, "utf8");

/** Why a path cannot be a file of a bundle, or null. */
export function bundlePathProblem(path: string): string | null {
  if (!PATH.test(path)) return `${path}: a template has template.yaml, README.md, and files under files/ and scripts/, named with letters, digits, dots, dashes and underscores`;
  if (path.split("/").some((part) => part === "." || part === "..")) return `${path}: cannot have . or .. in it`;
  return null;
}

/**
 * The hash an owner is shown and a box checks: every byte of every file, its path and whether it
 * can be run. Not the runner's hash, which leaves out titles and files no step names.
 */
export function bundleHash(files: BundleFile[]): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${file.path}\0${file.executable ? "x" : "-"}\0${createHash("sha256").update(file.content, "utf8").digest("hex")}\n`);
  }
  return hash.digest("hex");
}

/**
 * `secret:HUBSPOT_TOKEN` in `needs`, `secret: GITHUB_TOKEN` in a to-do item: a secret's name
 * (capitals, digits, underscores), never a value. `secret: hunter2` is not a name and is checked.
 */
const NAMED_SECRET = /(?<![A-Za-z0-9_.-])secret:\s*[A-Z][A-Z0-9_]{1,63}(?![A-Za-z0-9_-])/g;

/** Where each secret-looking line is, as `path: line N has …`. */
export function bundleSecrets(files: BundleFile[]): string[] {
  const found: string[] = [];
  for (const file of files) {
    const lines = file.content.split("\n");
    for (const [index, text] of lines.entries()) {
      // In template.yaml, `secret:NAME` is how a step or a to-do item names a secret it needs.
      // So is what a capture left for a person to fill in: `--token=FILL_IN` holds no token.
      const line = file.path === TEMPLATE_FILE ? text.replace(NAMED_SECRET, "${NAMED}").replaceAll(MCP_PLACEHOLDER, "") : text;
      const why = secretInText(line);
      if (why) found.push(`${file.path}: line ${index + 1} has ${why}, which looks like a secret. A template holds no secrets: name it in "needs", or refer to it as \${NAME}`);
    }
  }
  return found;
}

/**
 * The bundles a template's own `template.yaml` names in `uses`, by name, in order and each once.
 * Read leniently: what is wrong with the file is said by `loadBundle`. For the console, which puts
 * each named bundle's files with the template before it checks them.
 */
export function usedBundleNames(files: BundleFile[]): string[] {
  const yaml = files.find((file) => file.path === TEMPLATE_FILE);
  if (!yaml) return [];
  const problems: string[] = [];
  const template = parseTemplateText(yaml.content, "template", problems);
  return [...new Set((template?.uses ?? []).flatMap((use) => USED_BUNDLE.exec(bundlePath(use))?.[1] ?? []))];
}

export type LoadedBundle = LoadedTemplate & { bundleHash: string };

/**
 * Validates a bundle and gives its steps, as `loadTemplate` does for a folder. Throws a
 * `TemplateError` that lists every problem. The steps' `dir` is empty: nothing here is on disk.
 */
export function loadBundle(files: BundleFile[], options: { /** A draft made from an agent, for a person to finish: an MCP step may still have a part to fill in. */ draft?: boolean } = {}): LoadedBundle {
  const problems: string[] = [];
  // The files of the bundles a template uses are stored with it and count: said, so the number is not a surprise.
  const carried = files.filter((file) => typeof file?.path === "string" && bundleOfPath(file.path) !== null);
  const fromBundles = (bytes = false) => (carried.length ? `, ${bytes ? `${Math.ceil(carried.reduce((sum, file) => sum + Buffer.byteLength(typeof file.content === "string" ? file.content : "", "utf8"), 0) / 1024)} KB` : carried.length} of them from the bundles it uses (${[...new Set(carried.map((file) => bundleOfPath(file.path)))].join(", ")})` : "");
  if (files.length > BUNDLE_LIMITS.files) problems.push(`a template has at most ${BUNDLE_LIMITS.files} files; this one has ${files.length}${fromBundles()}`);
  const byPath = new Map<string, BundleFile>();
  let total = 0;
  for (const file of files) {
    const bad = bundlePathProblem(file.path);
    if (bad) problems.push(bad);
    else if (byPath.has(file.path)) problems.push(`${file.path}: this file is there twice`);
    else byPath.set(file.path, file);
    const size = bytes(file.content);
    total += size;
    if (size > BUNDLE_LIMITS.fileBytes) problems.push(`${file.path}: ${Math.ceil(size / 1024)} KB, and a file may be ${BUNDLE_LIMITS.fileBytes / 1024} KB`);
    // A NUL, or a character that could not be decoded: not text.
    if (file.content.includes("\0") || file.content.includes("�")) problems.push(`${file.path}: is not a text file`);
    else {
      // Characters that hide or reorder what a person reads: a script must be what it looks like.
      const at = file.content.split("\n").findIndex((line) => HIDDEN_CHARACTERS.test(line));
      if (at >= 0) problems.push(`${file.path}: line ${at + 1} has a control character or a character that changes the direction of the text. A template's files are plain text`);
    }
  }
  // A path cannot be a file and a folder at once: such a template could never be written to disk.
  for (const path of byPath.keys()) {
    const inside = [...byPath.keys()].find((other) => other.startsWith(`${path}/`));
    if (inside) problems.push(`${path}: is a file, and ${inside} needs it to be a folder`);
  }
  if (total > BUNDLE_LIMITS.totalBytes) problems.push(`the files are ${Math.ceil(total / 1024)} KB in all${fromBundles(true)}, and a template may be ${BUNDLE_LIMITS.totalBytes / 1024} KB`);
  problems.push(...bundleSecrets(files));

  const yaml = byPath.get(TEMPLATE_FILE);
  if (!yaml) throw new TemplateError([...problems, `no ${TEMPLATE_FILE}`]);
  const template = parseTemplateText(yaml.content, "template", problems);
  if (!template) throw new TemplateError(problems);
  /** The files under a folder of the bundle, as a source for the steps of the template in it. */
  const sourceAt = (folder: string, name: string): TemplateSource => ({
    dir: "",
    name,
    read: (relative) => {
      // The same file whether a step writes `scripts/a.sh` or `./scripts/a.sh`.
      const file = byPath.get(`${folder}${bundlePath(relative)}`);
      return file ? Buffer.from(file.content, "utf8") : null;
    },
    // A skill the template carries: the files under that folder, by their path inside it.
    list: (relative) => {
      const prefix = `${folder}${bundlePath(relative)}/`;
      const files = [...byPath.values()].filter((file) => file.path.startsWith(prefix)).map((file) => ({ path: file.path.slice(prefix.length), content: Buffer.from(file.content, "utf8"), executable: file.executable }));
      return files.length ? { files } : null;
    },
  });
  // The folder loader reports a token in a file a step names; here every file was checked above.
  const fromSteps: string[] = [];
  // The bundles it uses run first, in the order named, each once: as the folder loader does it.
  const steps: LoadedTemplate["steps"] = [];
  const todo = [];
  const used = new Set<string>();
  for (const use of template.uses) {
    const name = USED_BUNDLE.exec(bundlePath(use))?.[1];
    if (!name) {
      problems.push(`"uses": ${use} is not a bundle. Name a bundle as bundles/<name>`);
      continue;
    }
    if (used.has(name)) continue;
    used.add(name);
    const inside = byPath.get(`${bundleFolder(name)}/${TEMPLATE_FILE}`);
    if (!inside) {
      problems.push(`"uses": there is no bundle called ${name}`);
      continue;
    }
    const bundle = parseTemplateText(inside.content, `bundle ${name}`, problems);
    if (!bundle) continue;
    if (bundle.uses.length) problems.push(`bundle ${name}: a bundle cannot use bundles`);
    // Its steps are named `<bundle>/<step>` by the name in its own file: the two have to be the same name.
    if (bundle.name !== name) problems.push(`bundle ${name}: its template.yaml is named ${bundle.name}. A bundle's name is the name it is used by`);
    steps.push(...stepsOf(sourceAt(`${bundleFolder(name)}/`, `the bundle ${name}`), bundle, name, `bundle ${name}`, fromSteps));
    todo.push(...bundle.todo);
  }
  for (const name of new Set([...byPath.keys()].map(bundleOfPath).filter((name): name is string => name !== null))) if (!used.has(name)) problems.push(`${bundleFolder(name)}/: the template does not use a bundle called ${name}`);
  steps.push(...stepsOf(sourceAt("", "the template"), template, null, "template", fromSteps));
  todo.push(...template.todo);
  const ids = new Set<string>();
  for (const step of steps) {
    if (ids.has(step.id)) problems.push(`step "${step.id}": this id is used twice`);
    ids.add(step.id);
  }
  // With bundles, the rules for what is applied together hold for the whole set: each file passed
  // them by itself above, and ten jobs here and ten in a bundle are twenty on the agent.
  if (used.size) for (const problem of setProblems(steps)) problems.push(`template with its bundles: ${problem}`);
  const todoIds = new Set<string>();
  for (const item of todo) {
    if (todoIds.has(item.id)) problems.push(`todo "${item.id}": this id is used twice (in a bundle and in the template)`);
    todoIds.add(item.id);
  }
  problems.push(...fromSteps.filter((p) => !/ has .* on line \d+\. A (template|skill) holds no secrets/.test(p)));
  // What a capture left for a person to write: a template with one still in it is not finished.
  if (!options.draft)
    for (const step of steps)
      if (step.kind === "openclaw.mcp")
        for (const field of mcpPlaceholders(step.spec)) problems.push(`template: step "${step.id}": "${field}" still has ${MCP_PLACEHOLDER} in it. Write ${field === "url" ? "the rest of the address" : "the argument"} in its place`);
  if (problems.length) throw new TemplateError(problems);
  return { name: template.name, description: template.description, dir: "", steps, todo, hash: templateHash(steps, todo), bundleHash: bundleHash(files) };
}
