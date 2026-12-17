import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { boxContext, varsFromFile } from "./box.js";
import { main as ensure } from "./cli-cc.js";
import { refusesRoot, unexpected, watchSignals } from "./cli-shared.js";
import { readFileSync } from "node:fs";
import { bundleHash, loadBundle, type BundleFile } from "./bundle.js";
import { readBundleFolder, writeBundleFolder } from "./bundle-folder.js";
import { observeAgent, observeSkill } from "./capture.js";
import { loadTemplate } from "./load.js";
import { closing, exitCode, stepLine } from "./output.js";
import { probe } from "./probe.js";
import { reviewFiles } from "./review.js";
import { captureDir, makeCaptureFolder, packCapture, readCaptureHeld, writeCaptureHeld } from "./capture-session.js";
import { currentRepairs, folderHash, makeRepairFolder, packRepair, readRepairMeta, RepairOutdated, repairDir } from "./repair.js";
import { packSecrets } from "./redact.js";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { publicReport, runTemplate, UnknownStep, type Mode } from "./runner.js";
import { besideProblems, setItemOf, TemplateError } from "./schema.js";
import { checkNotesSet, isNotesPayloadId, parseNotesPayload } from "./notes-directory.js";
import { installNotesPayload } from "./notes-install.js";
import { installSkillPayload } from "./skill-install.js";
import { checkSkillPayload, isSkillPayloadId, parseSkillPayload } from "./skill-payload.js";

const USAGE = `cc-runbook: apply an agent template (template.yaml) to this agent.

  cc-runbook run [folder]                  apply every step that does not hold yet
  cc-runbook run [folder] --from <step>    continue from a step, after a failure
  cc-runbook run [folder] --only <a,b>     run only these steps
  cc-runbook run [folder] --check          show what would change; change nothing
  cc-runbook run [folder] --check --no-scripts   the same, without running the scripts of "run" steps
  cc-runbook facts [folder]                the template's name, the hash of its files and its steps (JSON); runs nothing
  cc-runbook verify [folder]               check every step; change nothing
  cc-runbook capture                       what this agent is set up with, as facts for the console (JSON); reads only
  cc-runbook review [folder]               the files the template keeps as the agent has them, with the template's text (JSON)
  cc-runbook capture --skill <name>        the files of one skill of the agent's own workspace, and nothing else (JSON)
  cc-runbook probe <folder> <verb> [arg]    one read for a Final check (state, readme, steps, verify, plugins, skills, config, file, tool, schedule); changes nothing
  cc-runbook capture-folder --session <id>      make a capture session's folder, empty, and print where it is
  cc-runbook capture-pack --session <id>        the files of that folder, checked as a template and for secrets (JSON)
  cc-runbook repair <folder> [--session <id>]   make this template's repair folder (a copy to edit a script in) and print where it is
  cc-runbook run <folder> --beside <folder>         a bundle beside what the agent has: checked together with it
  cc-runbook run <folder> --from <step> --repairs   run with the scripts of the repair folder, for the steps it changed
  cc-runbook pack <folder> [--session <id>]     what the repair folder changed, checked as a template and for secrets (JSON)
  cc-runbook ensure <kind> <field>=<value>...   one step by hand; the same as "cc-ensure"
  cc-runbook unpack <file> <folder> --hash <hash>   write a template the console handed out into a new folder
  cc-runbook skill <file> --hash <hash> --as <id>   install one skill the console's skills directory handed out
  cc-runbook notes <file> --hash <hash> --as <id>   put one set of the console's shared notes in the notes folder
                                                    (both: --name <name> refuses a payload of another name;
                                                    skill: --replace-changed also replaces a copy the
                                                    organization installed and that was changed here;
                                                    --keep-switch leaves the skill on or off as it is;
                                                    --only-over-record <hash> writes only over a copy
                                                    whose record names that hash as installed)

  folder            the template folder (default: the current one)
  --bundles <dir>   where the folders named in "uses" are (default: next to the template folder)
  --run-id <id>     the apply an owner confirmed, for ControlClaw settings
  --as <id>         the id the console knows this template by, when it is not the template's own name
  --vars <file>     a JSON file with the agent's "note" and "name", for file steps with fill and for scripts
  --skip-unconfirmed  go on past a ControlClaw setting that nobody confirmed, and report it as waiting
  --json            print the report as JSON
  --public          with --json: only what the console is told (no messages from the box, no log lines)

Exit code: 0 done, 1 a step failed, 2 --check found changes, 3 unpack, skill, notes: not the files that were named, 64 the template or the command is wrong, 130 stopped by a signal.`;

/** `cc-runbook`. Returns the exit code. */
export async function main(argv: string[], out: (line: string) => void = console.log, err: (line: string) => void = console.error): Promise<number> {
  // `cc-ensure` on a box is this command with `ensure` in front.
  if (argv[0] === "ensure") return ensure(argv, out, err);
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { check: { type: "boolean" }, from: { type: "string" }, only: { type: "string" }, bundles: { type: "string" }, "run-id": { type: "string" }, vars: { type: "string" }, as: { type: "string" }, hash: { type: "string" }, name: { type: "string" }, "skip-unconfirmed": { type: "boolean" }, "replace-changed": { type: "boolean" }, "keep-switch": { type: "boolean" }, skill: { type: "string" }, "only-over-record": { type: "string" }, "no-scripts": { type: "boolean" }, repairs: { type: "boolean" }, beside: { type: "string", multiple: true }, session: { type: "string" }, public: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    });
  } catch (error) {
    err(`${(error as Error).message}\n\n${USAGE}`);
    return 64;
  }
  const { values, positionals } = parsed;
  const [command, folder = ".", ...extra] = positionals;
  if (values.help || !command) {
    out(USAGE);
    return values.help ? 0 : 64;
  }
  if (command === "capture") return positionals.length === 1 ? capture(out, err, values.skill ?? null) : (err(USAGE), 64);
  if (command === "skill") {
    if (extra.length || !values.hash || !isSkillPayloadId(values.as)) return (err(USAGE), 64);
    return installSkill(resolve(folder), { hash: values.hash, as: values.as, runId: values["run-id"] ?? null, name: values.name ?? null, check: values.check === true, skipUnconfirmed: values["skip-unconfirmed"] === true, replaceChanged: values["replace-changed"] === true, keepSwitch: values["keep-switch"] === true, onlyOverRecord: values["only-over-record"] ?? null, public: values.public === true }, out, err);
  }
  if (command === "notes") {
    if (extra.length || !values.hash || !isNotesPayloadId(values.as)) return (err(USAGE), 64);
    return installNotes(resolve(folder), { hash: values.hash, as: values.as, name: values.name ?? null, check: values.check === true, public: values.public === true }, out, err);
  }
  if (command === "unpack") return extra.length === 1 && values.hash ? unpack(resolve(folder), resolve(extra[0] as string), values.hash, out, err) : (err(USAGE), 64);
  if (values.as !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(values.as)) {
    err("--as: must be lowercase letters, digits and dashes");
    return 64;
  }
  // A capture session's own folder (capture-session.ts): made empty for the session, and packed for it.
  if (command === "capture-folder" || command === "capture-pack") {
    if (positionals.length !== 1 || !values.session || !/^[A-Za-z0-9_-]{8,80}$/.test(values.session)) return (err(USAGE), 64);
    if (refusesRoot(err)) return 64;
    return captureSession(command, values.session, out);
  }
  if (command === "repair" || command === "pack") {
    if (extra.length || values.check || values.from || values.only) return (err(USAGE), 64);
    if (refusesRoot(err)) return 64;
    if (values.session !== undefined && !/^[A-Za-z0-9_-]{8,80}$/.test(values.session)) return (err("--session: not a session id"), 64);
    return repairCommand(command, resolve(folder), { bundles: values.bundles, as: values.as, session: values.session }, out, err);
  }
  if (command === "probe") {
    if (extra.length < 1 || extra.length > 2 || values.check || values.from || values.only || values["no-scripts"]) return (err(USAGE), 64);
    if (refusesRoot(err)) return 64;
    return probeCommand(resolve(folder), extra[0] as string, extra[1], { bundles: values.bundles, as: values.as, vars: values.vars }, out, err);
  }
  if ((command !== "run" && command !== "verify" && command !== "review" && command !== "facts") || extra.length || (command !== "run" && (values.check || values.from || values.only)) || (values["no-scripts"] && !values.check)) {
    err(USAGE);
    return 64;
  }
  if (refusesRoot(err)) return 64;
  if (command === "facts") return facts(resolve(folder), values.bundles ? resolve(values.bundles) : undefined, out, err);
  const mode: Mode = command === "verify" ? "verify" : values.check ? "check" : "run";

  let template;
  try {
    template = loadTemplate(resolve(folder), { bundlesRoot: values.bundles ? resolve(values.bundles) : undefined });
    // A template an organization keeps has an id of the console's. Its state file and its ControlClaw
    // settings go by that id, so two of them with the same name in their files stay apart.
    if (values.as) template = { ...template, name: values.as };
    // A bundle applied beside what the agent has (`--beside <folder>`, once for its template and
    // once for each other bundle): the rules for what is on one agent hold for all of it together.
    // A folder that cannot be read says nothing, and is not this bundle's to answer for.
    if (mode !== "verify" && values.beside?.length) {
      const has = values.beside.flatMap((other) => {
        try {
          const loaded = loadTemplate(resolve(other));
          return [{ from: loaded.name, steps: loaded.steps.map(setItemOf) }];
        } catch {
          return [];
        }
      });
      const clash = besideProblems(template.steps.map(setItemOf), has);
      if (clash.length) throw new TemplateError(clash.map((problem) => `with what this agent already has: ${problem}`));
    }
  } catch (error) {
    if (!(error instanceof TemplateError)) throw error;
    err(`The template has ${error.problems.length === 1 ? "a problem" : `${error.problems.length} problems`}. Nothing was run.\n${error.problems.map((p) => `  ${p}`).join("\n")}`);
    return 64;
  }

  let vars;
  try {
    vars = varsFromFile(values.vars);
  } catch {
    err(`--vars: ${values.vars} is not a JSON file that can be read`);
    return 64;
  }
  if (command === "review") {
    const { context } = boxContext(null, vars);
    out(JSON.stringify({ template: template.name, files: reviewFiles(template, context) }));
    return 0;
  }
  // With --repairs, the steps the agent's repair folder changed run from there. A folder whose
  // template.yaml is not this template's is one of another version: it is left unused, and said so.
  const box = boxContext(values["run-id"] ?? null, vars);
  let repaired: string[] = [];
  // Made from files the template no longer has (an update shipped other scripts): not used, and said in the report.
  let repairOutdated = false;
  if (values.repairs && box.stateDir && existsSync(repairDir(box.stateDir, template.name))) {
    try {
      ({ template, repaired } = currentRepairs(template, box.stateDir, { bundlesRoot: values.bundles ? resolve(values.bundles) : undefined }));
    } catch (error) {
      if (!(error instanceof TemplateError)) throw error;
      repairOutdated = error instanceof RepairOutdated;
      err(`The repair folder is not used: ${error.problems[0]}.`);
    }
  }
  const width = Math.max(...template.steps.map((s) => s.id.length), 4);
  const signals = watchSignals();
  try {
    const report = await runTemplate(template, {
      ...box,
      repaired,
      repairOutdated,
      mode,
      skipUnconfirmed: values["skip-unconfirmed"] === true,
      noScripts: values["no-scripts"] === true,
      from: values.from,
      only: values.only ? values.only.split(",").map((id) => id.trim()).filter(Boolean) : undefined,
      interrupted: signals.interrupted,
      onUnexpected: unexpected(err),
      onStep: values.json ? undefined : (result) => out(stepLine(result, width)),
    });
    // A check of a capture session's folder, by that session: what it found is kept for the pack (capture-session.ts).
    const capturing = mode === "verify" ? /^(.*)\/\.controlclaw\/capture\/([A-Za-z0-9_-]{8,80})$/.exec(resolve(folder)) : null;
    if (capturing && capturing[1] === (process.env.HOME ?? homedir())) writeCaptureHeld(capturing[1], capturing[2] as string, report.steps.map((s) => ({ id: s.id, holds: s.status === "ok" })), report.finishedAt);
    if (values.json) out(JSON.stringify(values.public ? publicReport(report) : report, null, 2));
    else {
      const bundles = values.bundles ? ` --bundles ${values.bundles}` : "";
      for (const line of closing(report, { from: (step) => `cc-runbook run ${folder}${bundles} --from ${step}` })) out(line);
    }
    return exitCode(report);
  } catch (error) {
    if (!(error instanceof UnknownStep)) throw error;
    err(error.message);
    return 64;
  } finally {
    signals.done();
  }
}

/**
 * `cc-runbook capture-folder` prints the session's folder, made empty. `cc-runbook capture-pack`
 * prints its files as JSON with whether each step holds on this agent now, and exits 0; or
 * `{ problems }` and exits 1; or `{ none: true }` when the session wrote no template.
 */
function captureSession(command: "capture-folder" | "capture-pack", session: string, out: (line: string) => void): number {
  const home = process.env.HOME ?? homedir();
  if (command === "capture-folder") {
    out(makeCaptureFolder(home, session));
    return 0;
  }
  const dir = captureDir(home, session);
  if (!existsSync(join(dir, "template.yaml"))) {
    out(JSON.stringify({ none: true }));
    return 0;
  }
  const answer = packCapture(dir, packSecrets(process.env.KEYS_DIR ?? "/opt/controlclaw/keys", join(home, ".openclaw")));
  if (!answer.ok) {
    out(JSON.stringify({ problems: answer.problems }));
    return 1;
  }
  // Whether each step held, as the session's own last `cc-runbook verify` of this folder found it,
  // and only if the folder is still the files that was run on. No script is run here: a pack may
  // be asked for after the session ended, and the folder's scripts are a coding agent's.
  const record = readCaptureHeld(home, session, answer.files);
  out(JSON.stringify({ files: answer.files, held: record?.held ?? [], at: record?.at ?? new Date().toISOString() }));
  return 0;
}

/**
 * `cc-runbook repair` and `cc-runbook pack` (repair.ts). `repair` prints the repair folder's path.
 * `pack` prints the changed files as JSON and exits 0, or `{ problems }` and exits 1.
 */
function repairCommand(command: "repair" | "pack", folder: string, options: { bundles?: string; as?: string; session?: string }, out: (line: string) => void, err: (line: string) => void): number {
  let template;
  try {
    template = loadTemplate(folder, { bundlesRoot: options.bundles ? resolve(options.bundles) : undefined });
    if (options.as) template = { ...template, name: options.as };
  } catch (error) {
    if (!(error instanceof TemplateError)) throw error;
    err("The template on this agent could not be read.");
    return 64;
  }
  const home = process.env.HOME ?? homedir();
  const stateDir = process.env.CC_RUNBOOK_STATE ?? join(home, ".controlclaw", "runbook");
  if (command === "repair") {
    out(makeRepairFolder(folder, stateDir, template.name, options.session ?? null));
    return 0;
  }
  const scratch = repairDir(stateDir, template.name);
  if (!existsSync(scratch)) {
    out(JSON.stringify({ none: true }));
    return 0;
  }
  // Only a copy this session made, from the files the template has now. A folder that was there
  // before the session, or one left by another, is not what this repair wrote.
  const meta = readRepairMeta(stateDir, template.name);
  if (options.session !== undefined && meta?.session !== options.session) {
    out(JSON.stringify({ none: true }));
    return 0;
  }
  if (!meta || meta.base !== folderHash(folder)) {
    out(JSON.stringify({ problems: ["the repair folder was made from an earlier version of this template's files, so its changes are not proposed"] }));
    return 1;
  }
  const answer = packRepair(template, readBundleFolder(folder), scratch, packSecrets(process.env.KEYS_DIR ?? "/opt/controlclaw/keys", join(home, ".openclaw")), bundleHash);
  out(JSON.stringify(answer.ok ? answer.pack : { problems: answer.problems }));
  return answer.ok ? 0 : 1;
}

/** `cc-runbook probe`: one read-only answer about this agent and its template (probe.ts). Exit 1 when the verb was refused or had no answer. */
async function probeCommand(folder: string, verb: string, arg: string | undefined, options: { bundles?: string; as?: string; vars?: string }, out: (line: string) => void, err: (line: string) => void): Promise<number> {
  let template;
  try {
    template = loadTemplate(folder, { bundlesRoot: options.bundles ? resolve(options.bundles) : undefined });
    if (options.as) template = { ...template, name: options.as };
  } catch (error) {
    if (!(error instanceof TemplateError)) throw error;
    err("The template on this agent could not be read.");
    return 64;
  }
  let vars;
  try {
    vars = varsFromFile(options.vars);
  } catch {
    err(`--vars: ${options.vars} is not a JSON file that can be read`);
    return 64;
  }
  const run = boxContext(null, vars);
  if (!run.stateDir) return 64;
  // A test of the agent checks the steps as the agent runs them: with its repaired scripts.
  if (existsSync(repairDir(run.stateDir, template.name))) {
    try {
      template = currentRepairs(template, run.stateDir).template;
    } catch (error) {
      if (!(error instanceof TemplateError)) throw error;
    }
  }
  const answer = await probe(template, verb, arg, { box: run.context, stateDir: run.stateDir, redact: run.redact ?? ((text) => text), run });
  out(answer.text);
  return answer.ok ? 0 : 1;
}

/**
 * `cc-runbook facts`: what a template is, read from its own files and nothing else. The agent hands
 * this to the firewall, which writes the confirmation message from it.
 */
function facts(folder: string, bundlesRoot: string | undefined, out: (line: string) => void, err: (line: string) => void): number {
  try {
    const template = loadTemplate(folder, { bundlesRoot });
    // `mcp`: the organization's MCP servers the template gives (`managed: true`), for the code message:
    // the firewall gives them under the apply's ticket without a code of their own.
    const mcp = template.steps.flatMap((s) => (s.kind === "openclaw.mcp" && (s.spec as { managed?: boolean; name: string }).managed ? [(s.spec as { name: string }).name] : []));
    out(JSON.stringify({ name: template.name, hash: bundleHash(readBundleFolder(folder)), steps: template.steps.map((s) => ({ id: s.id, kind: s.kind })), ...(mcp.length ? { mcp: [...new Set(mcp)] } : {}) }));
    return 0;
  } catch (error) {
    if (!(error instanceof TemplateError)) throw error;
    err(`The template has ${error.problems.length === 1 ? "a problem" : `${error.problems.length} problems`}.\n${error.problems.map((p) => `  ${p}`).join("\n")}`);
    return 64;
  }
}

/** `cc-runbook capture`: prints what `observeAgent` read. Facts for the console to check, not a template. */
async function capture(out: (line: string) => void, err: (line: string) => void, skill: string | null = null): Promise<number> {
  if (refusesRoot(err)) return 64;
  const { context } = boxContext(null);
  // `--skill <name>`: that one skill of the agent's own, and nothing else of this agent.
  if (skill !== null) {
    out(JSON.stringify(observeSkill(context, skill)));
    return 0;
  }
  out(JSON.stringify(await observeAgent(context)));
  return 0;
}

/**
 * Writes a template the console handed out (a JSON file with its files) into a folder that is not
 * there yet. Checked first, in full, by the same rules the console used, and its hash must be the
 * one the agent was told: nothing is written otherwise.
 */
function unpack(file: string, folder: string, hash: string, out: (line: string) => void, err: (line: string) => void): number {
  if (refusesRoot(err)) return 64;
  let files: BundleFile[];
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { files?: unknown };
    if (!Array.isArray(raw.files) || !raw.files.every((f): f is BundleFile => !!f && typeof f === "object" && typeof (f as BundleFile).path === "string" && typeof (f as BundleFile).content === "string" && typeof (f as BundleFile).executable === "boolean")) throw new Error("shape");
    files = raw.files.map((f) => ({ path: f.path, executable: f.executable, content: f.content }));
  } catch {
    err(`${file} is not a template the console handed out`);
    return 64;
  }
  try {
    const bundle = loadBundle(files);
    if (bundle.bundleHash !== hash) {
      err("The template is not the one that was confirmed (its hash is different). Nothing was written.");
      return 3;
    }
    writeBundleFolder(folder, files);
  } catch (error) {
    if (!(error instanceof TemplateError)) {
      // The disk said no (no room, a path that is a file and a folder). Not a crash: an answer.
      err(`The template could not be written (${(error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.name : "error")}). Nothing is run from it.`);
      return 64;
    }
    err(`The template has ${error.problems.length === 1 ? "a problem" : `${error.problems.length} problems`}. Nothing was written.\n${error.problems.map((p) => `  ${p}`).join("\n")}`);
    return 64;
  }
  out(`wrote ${files.length} file${files.length === 1 ? "" : "s"}`);
  return 0;
}

/**
 * `cc-runbook skill`: installs one skill of the console's skills directory from the payload the
 * console handed out (`skill-payload.ts`). The files are checked first, in full, by the check the
 * console stores a skill by, and their hash must be the one the agent was told: nothing is written
 * otherwise. Then the skill's own settings steps and the install run as a template would, from a
 * folder that is removed afterwards, and the report is printed as JSON. `--check` changes nothing.
 */
async function installSkill(file: string, options: { hash: string; as: string; name?: string | null; runId: string | null; check: boolean; skipUnconfirmed: boolean; replaceChanged?: boolean; keepSwitch?: boolean; onlyOverRecord?: string | null; public: boolean }, out: (line: string) => void, err: (line: string) => void): Promise<number> {
  if (refusesRoot(err)) return 64;
  let parsed: ReturnType<typeof parseSkillPayload> = null;
  try {
    parsed = parseSkillPayload(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    /* said just below */
  }
  if (!parsed) {
    err(`${file} is not a skill the console handed out`);
    return 64;
  }
  if (parsed.payload.hash !== options.hash) {
    err("The skill is not the one that was named (its hash is different). Nothing was written.");
    return 3;
  }
  // The name a confirmation was given for: a payload of another name is another skill's folder.
  if (options.name && parsed.payload.skill.name !== options.name) {
    err("The skill is not the one that was named (its name is different). Nothing was written.");
    return 3;
  }
  const checked = checkSkillPayload(parsed);
  if (!checked.ok) {
    err(`The skill has ${checked.problems.length === 1 ? "a problem" : `${checked.problems.length} problems`}. Nothing was written.\n${checked.problems.map((p) => `  ${p}`).join("\n")}`);
    return checked.why === "wrong-hash" ? 3 : 64;
  }
  const signals = watchSignals();
  try {
    const report = await installSkillPayload(parsed, checked.skill, { ...boxContext(options.runId), as: options.as, mode: options.check ? "check" : "run", skipUnconfirmed: options.skipUnconfirmed, replaceChanged: options.replaceChanged === true, keepSwitch: options.keepSwitch === true, onlyOverRecord: options.onlyOverRecord ?? null, interrupted: signals.interrupted });
    out(JSON.stringify(options.public ? publicReport(report) : report, null, 2));
    return exitCode(report);
  } catch (error) {
    if (error instanceof TemplateError) {
      err(`The skill has ${error.problems.length === 1 ? "a problem" : `${error.problems.length} problems`}. Nothing was installed.\n${error.problems.map((p) => `  ${p}`).join("\n")}`);
      return 64;
    }
    // The disk said no. Not a crash: an answer.
    err(`The skill could not be written (${(error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.name : "error")}). Nothing was installed.`);
    return 64;
  } finally {
    signals.done();
  }
}

/**
 * `cc-runbook notes`: puts one set of the console's shared notes in the agent's notes folder, from
 * the payload the console handed out. The files are checked first, in full, by the check the console
 * stores a set by, and their hash must be the one the agent was told: nothing is written otherwise.
 * The root helper `cc-notes` then writes the set, and the report is printed as JSON. `--check`
 * changes nothing.
 */
async function installNotes(file: string, options: { hash: string; as: string; name?: string | null; check: boolean; public: boolean }, out: (line: string) => void, err: (line: string) => void): Promise<number> {
  if (refusesRoot(err)) return 64;
  let parsed: ReturnType<typeof parseNotesPayload> = null;
  try {
    parsed = parseNotesPayload(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    /* said just below */
  }
  if (!parsed) {
    err(`${file} is not a set of notes the console handed out`);
    return 64;
  }
  if (parsed.payload.hash !== options.hash) {
    err("The notes are not the ones that were named (their hash is different). Nothing was written.");
    return 3;
  }
  // The hash is over the files, not the set's name, and the name is the folder that is replaced:
  // a set that was confirmed under one name is not written under another.
  if (options.name && parsed.payload.set.name !== options.name) {
    err("The notes are not the ones that were named (the set's name is different). Nothing was written.");
    return 3;
  }
  const checked = checkNotesSet(parsed.files, parsed.payload.set.always);
  if (!checked.ok) {
    err(`The notes have ${checked.problems.length === 1 ? "a problem" : `${checked.problems.length} problems`}. Nothing was written.\n${checked.problems.map((p) => `  ${p}`).join("\n")}`);
    return 64;
  }
  if (checked.set.hash !== options.hash) {
    err("The notes are not the ones that were named (their files have another hash). Nothing was written.");
    return 3;
  }
  const signals = watchSignals();
  try {
    const report = await installNotesPayload(parsed, { ...boxContext(null), as: options.as, mode: options.check ? "check" : "run", interrupted: signals.interrupted });
    out(JSON.stringify(options.public ? publicReport(report) : report, null, 2));
    return exitCode(report);
  } catch (error) {
    if (error instanceof TemplateError) {
      err(`The notes have ${error.problems.length === 1 ? "a problem" : `${error.problems.length} problems`}. Nothing was written.\n${error.problems.map((p) => `  ${p}`).join("\n")}`);
      return 64;
    }
    err(`The notes could not be written (${(error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.name : "error")}). Nothing was put in place.`);
    return 64;
  } finally {
    signals.done();
  }
}
