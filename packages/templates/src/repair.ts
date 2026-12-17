import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bundleHash, bundleSecrets, loadBundle, type BundleFile } from "./bundle.js";
import { readBundleFolder } from "./bundle-folder.js";
import { loadTemplate, TEMPLATE_FILE, type LoadedTemplate } from "./load.js";
import { MIN_SECRET_LENGTH } from "@controlclaw/log-redact";
import { TemplateError } from "./schema.js";

/**
 * Repairing a step of a template on an agent (docs/plans/template-ai-sessions.md, "Repair").
 *
 * A Doctor session fixes the box, and when a step's script itself is wrong it edits a copy of the
 * template, the repair folder, never the agent's kept copy. Three things live here:
 *
 * - where the repair folder is, and how it is made (`makeRepairFolder`);
 * - how a run takes scripts from it (`withRepairs`): only for steps whose own files changed, and
 *   only when its `template.yaml` is the template's, byte for byte, so the list of steps an owner
 *   confirmed is the list that runs;
 * - the pack (`packRepair`): what changed, checked as a template and for secrets, to be shown to
 *   the owner and, if they send it, proposed as an update of the template. Text from a running
 *   agent becomes a template other agents get only through here, so the checks are strict and a
 *   hit refuses the pack; nothing is masked and passed on.
 */

/** Where the repair folder of a template is on an agent. One for each template the agent has. */
export function repairDir(stateDir: string, template: string): string {
  return join(stateDir, "repair", template);
}

/**
 * What is kept beside a repair folder (`repair/<template>.json`, not in it: the folder is only the
 * template's files). `base` is the hash of the template's files the copy was made from: a folder
 * whose base is not the template's hash now is outdated and is not used. `session` is the Doctor
 * session that made the copy, or null for one made by hand.
 */
export type RepairMeta = { base: string; session: string | null; at: string };
const metaPath = (stateDir: string, template: string) => join(stateDir, "repair", `${template}.json`);
export function readRepairMeta(stateDir: string, template: string): RepairMeta | null {
  try {
    const raw = JSON.parse(readFileSync(metaPath(stateDir, template), "utf8")) as Partial<RepairMeta>;
    return typeof raw.base === "string" && /^[a-f0-9]{64}$/.test(raw.base) && (raw.session === null || typeof raw.session === "string") ? { base: raw.base, session: raw.session, at: typeof raw.at === "string" ? raw.at : "" } : null;
  } catch {
    return null;
  }
}
/** The hash of a template folder's files as they are now. */
export const folderHash = (dir: string) => bundleHash(readBundleFolder(dir));

/**
 * The repair folder of a template, for one Doctor session: a fresh copy of the template's files.
 * A folder that was there before this session is removed first, whoever made it, so what a repair
 * proposes is what was written during that repair. The same session asking again gets its own
 * folder back as it is. Returns the folder.
 */
export function makeRepairFolder(templateDir: string, stateDir: string, name: string, session: string | null = null): string {
  const dir = repairDir(stateDir, name);
  const meta = readRepairMeta(stateDir, name);
  if (existsSync(dir) && meta && session !== null && meta.session === session) return dir;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  cpSync(templateDir, dir, { recursive: true, dereference: false, errorOnExist: true });
  writeFileSync(metaPath(stateDir, name), JSON.stringify({ base: folderHash(templateDir), session, at: new Date().toISOString() } satisfies RepairMeta), { mode: 0o600 });
  return dir;
}

/** Removes a template's repair folder and its record. */
export function dropRepairFolder(stateDir: string, name: string): void {
  rmSync(metaPath(stateDir, name), { force: true });
  rmSync(repairDir(stateDir, name), { recursive: true, force: true });
}

/** The repair folder was made from other files than the template has now (an update shipped new scripts): it is not used. */
export class RepairOutdated extends TemplateError {
  constructor() {
    super(["the repair folder was made from an earlier version of this template's files"]);
  }
}

/**
 * `withRepairs` for the agent's own repair folder, when it is still the template's: made from the
 * files the template has now. Throws `RepairOutdated` when it is not (or has no record), and any
 * other `TemplateError` of `withRepairs`.
 */
export function currentRepairs(base: LoadedTemplate, stateDir: string, options: { bundlesRoot?: string } = {}): { template: LoadedTemplate; repaired: string[] } {
  const meta = readRepairMeta(stateDir, base.name);
  if (!meta || meta.base !== folderHash(base.dir)) throw new RepairOutdated();
  return withRepairs(base, repairDir(stateDir, base.name), options);
}

/**
 * The template with the repaired steps taken from the repair folder. A step is repaired when its
 * hash there differs: its script, or a file it names, was changed. Throws a `TemplateError` when
 * the folder's `template.yaml` is not the template's own.
 */
export function withRepairs(base: LoadedTemplate, scratch: string, options: { bundlesRoot?: string } = {}): { template: LoadedTemplate; repaired: string[] } {
  let copy: string;
  try {
    copy = readFileSync(join(scratch, TEMPLATE_FILE), "utf8");
  } catch {
    // Removed or renamed in the copy: not a repair folder any more, and never a reason for a run to stop.
    throw new TemplateError(["the repair folder has no template.yaml"]);
  }
  if (copy !== readFileSync(join(base.dir, TEMPLATE_FILE), "utf8")) {
    throw new TemplateError(["the repair folder's template.yaml is not the template's: a repair changes scripts and files, not the list of steps"]);
  }
  const fixed = loadTemplate(scratch, options);
  const repaired: string[] = [];
  const steps = base.steps.map((step) => {
    // A bundle's steps are the bundle's, not this template's: a repair does not reach into them.
    const other = step.bundle === null ? fixed.steps.find((s) => s.id === step.id && s.bundle === null) : undefined;
    if (!other || other.hash === step.hash) return step;
    repaired.push(step.id);
    return other;
  });
  return { template: { ...base, steps }, repaired };
}

export type RepairPack = {
  /** The hash of the template's files as they are in its own folder. */
  base: string;
  /** Every file that differs from the template's, or is new, as it is in the repair folder. */
  files: BundleFile[];
  /** The same files as the template has them; a new file is not here. For the owner's diff. */
  before: BundleFile[];
  /** The steps whose files changed. */
  steps: string[];
};

/** A firewall stand-in: not a secret, but one agent's own, and useless or wrong on another. */
const STAND_IN = /\b(cctc_|ccb_)[A-Za-z0-9_-]{8,}|\bCC-[A-Z]{2,12}-[A-Fa-f0-9]{16,}/;

function forms(value: string): string[] {
  return [value, Buffer.from(value, "utf8").toString("base64"), Buffer.from(value, "utf8").toString("base64url"), encodeURIComponent(value)].filter((form, at, all) => form.length >= MIN_SECRET_LENGTH && all.indexOf(form) === at);
}

/**
 * Where files hold a secret: a line with the shape of one (`bundleSecrets`), one of the box's own
 * values in plain, base64 or URL-encoded form, or a firewall stand-in. Names the file and the
 * line, never the value.
 */
export function secretProblems(files: BundleFile[], secrets: string[]): string[] {
  const problems = bundleSecrets(files);
  const needles = secrets.flatMap(forms);
  for (const file of files) {
    for (const [index, line] of file.content.split("\n").entries()) {
      if (needles.some((needle) => line.includes(needle))) problems.push(`${file.path}: line ${index + 1} holds a value this agent keeps secret. A template holds no secrets: refer to it as \${NAME} and name it in "needs"`);
      else if (STAND_IN.test(line)) problems.push(`${file.path}: line ${index + 1} holds a stand-in that belongs to this agent only. Refer to the secret as \${NAME} and name it in "needs"`);
    }
  }
  return problems;
}

/**
 * The changed files of a repair folder, or why they cannot be proposed. `secrets` are the values
 * this box knows (its key files, OpenClaw's `.env`): none may be in a file, in plain, base64 or
 * URL-encoded form. A problem names the file and the line, never the value.
 */
export function packRepair(base: LoadedTemplate, baseFiles: BundleFile[], scratch: string, secrets: string[], hashOf: (files: BundleFile[]) => string): { ok: true; pack: RepairPack } | { ok: false; problems: string[] } {
  let files: BundleFile[];
  let repaired: string[];
  try {
    files = readBundleFolder(scratch);
    // A valid template by the same rules as one an owner saves: paths, sizes, text only, the schema.
    loadBundle(files);
    repaired = withRepairs(base, scratch).repaired;
  } catch (error) {
    if (!(error instanceof TemplateError)) throw error;
    return { ok: false, problems: error.problems };
  }
  const before = new Map(baseFiles.map((f) => [f.path, f]));
  const changed = files.filter((f) => { const was = before.get(f.path); return !was || was.content !== f.content || was.executable !== f.executable; });
  const problems = secretProblems(changed, secrets);
  if (baseFiles.some((f) => !files.some((g) => g.path === f.path))) problems.push("a file of the template is missing from the repair folder: a repair changes files, it does not remove them");
  if (problems.length) return { ok: false, problems };
  return { ok: true, pack: { base: hashOf(baseFiles), files: changed, before: changed.flatMap((f) => (before.has(f.path) ? [before.get(f.path)!] : [])), steps: repaired } };
}
