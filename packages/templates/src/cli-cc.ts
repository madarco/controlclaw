import { boxContext } from "./box.js";
import { refusesRoot, unexpected, watchSignals } from "./cli-shared.js";
import { loadStep } from "./load.js";
import { exitCode, stepLine } from "./output.js";
import { runTemplate } from "./runner.js";
import { KINDS, mcpReferences, TemplateError } from "./schema.js";

const USAGE = `cc-ensure: make one thing true on this agent, with the same step kinds a template uses.

  cc-ensure <kind> <field>=<value>... [--check] [--restart] [--dir <folder>] [--run-id <id>] [--json]

  kinds: ${KINDS.join(", ")}

  cc-ensure openclaw.config path=agents.defaults.thinkingDefault value=medium
  cc-ensure openclaw.plugin package=@openclaw/brave-search config.maxResults=8
  cc-ensure skill name=house-style from=files/skills/house-style --dir ./sales-assistant
  cc-ensure skill name=weather enabled=false
  cc-ensure notes set=products from=files/notes/products --dir ./sales-assistant
  cc-ensure schedule name=morning-brief cron='0 8 * * *' message='Morning brief: today, in short.'
  cc-ensure mcp name=docs url=https://mcp.example.com/mcp transport=streamable-http
  cc-ensure line file=notes/todo.md match='^- \[ \] call' line='- [ ] call Anna'
  cc-ensure file path=SOUL.md from=files/SOUL.md ifMissing=true --dir ./sales-assistant
  cc-ensure run apply=scripts/apply.sh verify=scripts/verify.sh --dir ./sales-assistant

  A value is read as JSON when it is JSON (8, true, ["a"]), and as text otherwise.
  --check     show whether it would change; change nothing
  --restart   restart OpenClaw if the step changed something
  --dir       the folder that "from", "apply" and "verify" are in (default: the current one)

Exit code: 0 done, 1 failed, 2 --check found a change, 64 the command is wrong.`;

const FLAGS = new Set(["--check", "--restart", "--json"]);
const TEXT_FIELDS = new Set(["path", "file", "from", "match", "line", "apply", "verify", "tool", "package", "id", "mode", "name", "cron", "every", "timeZone", "message", "url", "command"]);

/** `a.b=1 c=x` as `{a:{b:1},c:"x"}`. */
export function fieldsFrom(pairs: string[]): Record<string, unknown> {
  const spec: Record<string, unknown> = {};
  for (const pair of pairs) {
    const at = pair.indexOf("=");
    if (at < 1) throw new Error(`"${pair}" is not field=value`);
    const keys = pair.slice(0, at).split(".");
    if (keys.some((key) => key === "" || key === "__proto__" || key === "constructor" || key === "prototype")) throw new Error(`"${pair.slice(0, at)}" is not a field name`);
    const text = pair.slice(at + 1);
    let value: unknown = text;
    // Paths, patterns and names stay text even when they look like JSON; other values may be JSON.
    if (!(keys.length === 1 && TEXT_FIELDS.has(keys[0] ?? ""))) {
      try {
        value = JSON.parse(text);
      } catch {
        value = text;
      }
    }
    let target = spec;
    for (const key of keys.slice(0, -1)) target = (target[key] ??= {}) as Record<string, unknown>;
    target[keys[keys.length - 1] as string] = value;
  }
  return spec;
}

/** `cc-ensure`. Returns the exit code. */
export async function main(argv: string[], out: (line: string) => void = console.log, err: (line: string) => void = console.error): Promise<number> {
  const [command, named, ...rest] = argv;
  // `skill`, `notes`, `schedule` and `mcp` are short for the kinds' full names.
  const kind = named === "skill" || named === "notes" || named === "schedule" || named === "mcp" ? `openclaw.${named}` : named;
  if (command === "--help" || command === "-h" || argv.includes("--help")) {
    out(USAGE);
    return 0;
  }
  if (command !== "ensure" || !kind) {
    err(USAGE);
    return 64;
  }
  if (!(KINDS as readonly string[]).includes(kind)) {
    err(`"${kind}" is not a kind. The kinds are: ${KINDS.join(", ")}`);
    return 64;
  }
  const flags = new Set<string>();
  const pairs: string[] = [];
  let dir = ".";
  let runId: string | null = null;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (FLAGS.has(arg)) flags.add(arg);
    else if (arg === "--dir" || arg === "--run-id") {
      const value = rest[++i];
      if (!value) {
        err(`${arg} needs a value`);
        return 64;
      }
      if (arg === "--dir") dir = value;
      else runId = value;
    } else if (arg.startsWith("--")) {
      err(`unknown option ${arg}\n\n${USAGE}`);
      return 64;
    } else pairs.push(arg);
  }

  // One step is a template with one step: the same validation, the same code.
  let template;
  try {
    const fields = fieldsFrom(pairs);
    // A template names the secrets its MCP server refers to, for its to-do list. By hand there is no list: they are named here.
    const needs = kind === "openclaw.mcp" ? mcpReferences(fields as Parameters<typeof mcpReferences>[0]).map((name) => `secret:${name}`) : [];
    template = loadStep(dir, { [kind]: fields, ...(needs.length ? { needs } : {}), ...(flags.has("--restart") ? { restart: "openclaw" } : {}) });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const problems = error instanceof TemplateError ? error.problems : [error.message];
    err(problems.map((p) => p.replace(/^(ensure: )?step "ensure": /, "")).join("\n"));
    return 64;
  }
  if (refusesRoot(err)) return 64;
  const signals = watchSignals();
  const report = await runTemplate(template, {
    ...boxContext(runId),
    stateDir: undefined,
    mode: flags.has("--check") ? "check" : "run",
    interrupted: signals.interrupted,
    onUnexpected: unexpected(err),
    onStep: flags.has("--json") ? undefined : (result) => out(stepLine(result, null)),
  }).finally(signals.done);
  if (flags.has("--json")) out(JSON.stringify(report, null, 2));
  else if (report.restart === "done") out("OpenClaw was restarted");
  else if (report.restart === "failed") err("OpenClaw could not be restarted");
  return exitCode(report);
}
