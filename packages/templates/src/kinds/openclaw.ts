import { CONFIG_CHANGED_MEANWHILE } from "../config-retry.js";
import { pluginId } from "../schema.js";
import { isObject } from "../util.js";
import { differences, lastLine, logOutput, StepFailure, type Context, type ExecResult, type Kind } from "./types.js";

/**
 * The OpenClaw kinds. Both go through OpenClaw's own CLI (`plugins list|install|enable|disable`,
 * `config get|set|patch`), which validates every write against its schema and decides by itself
 * whether the gateway has to restart. Nothing here edits `openclaw.json`.
 */

const READ_MS = 60_000;
const WRITE_MS = 120_000;
const INSTALL_MS = 10 * 60_000;

/** What reading from OpenClaw needs of the box. */
export type Cli = Pick<Context, "exec" | "openclaw" | "env">;

export function cli(ctx: Cli, args: string[], timeoutMs: number, stdin?: string): Promise<ExecResult> {
  return ctx.exec(ctx.openclaw, args, { timeoutMs, stdin, env: ctx.env });
}

/** The CLI prints log lines before its JSON, and some of those start with a bracket too. */
export function jsonFrom(stdout: string): unknown {
  const lines = stdout.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*([[{"\d-]|true\b|false\b|null\b)/.test(lines[i] ?? "")) continue;
    try {
      return JSON.parse(lines.slice(i).join("\n"));
    } catch {
      /* a log line; the answer starts further down */
    }
  }
  throw new StepFailure("OpenClaw printed no answer that could be read");
}

/** A config value by path, or `undefined` when the path is valid and nothing is set there. */
export async function configGet(ctx: Cli, path: string): Promise<unknown> {
  const result = await cli(ctx, ["config", "get", path, "--json"], READ_MS);
  if (result.code === 0) return jsonFrom(result.stdout);
  let message = lastLine(result);
  try {
    const answer = jsonFrom(result.stdout || result.stderr) as { error?: { message?: string } };
    message = answer.error?.message ?? message;
  } catch {
    /* keep the last line */
  }
  if (/valid but unset/i.test(message)) return undefined;
  throw new StepFailure(message.split(". Run openclaw")[0] ?? message);
}

/**
 * `CONFIG_CHANGED_MEANWHILE`: on a new agent that refusal is the usual case, not the rare one: its
 * model, channels and tools are being written in the same minutes a template is applied.
 */
const WRITE_TRIES = 6;
const WRITE_RETRY_MS = 4_000;

/** One `openclaw config` write, sent again while OpenClaw says its config changed meanwhile. Also used by the skill step. */
export async function configWrite(ctx: Context, args: string[], stdin?: string, wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const result = await cli(ctx, ["config", ...args], WRITE_MS, stdin);
    logOutput(ctx, result);
    if (result.code === 0) return;
    const output = `${result.stdout}\n${result.stderr}`;
    if (CONFIG_CHANGED_MEANWHILE.test(output) && attempt < WRITE_TRIES) {
      await wait(ctx.retryWaitMs ?? WRITE_RETRY_MS);
      continue;
    }
    const refused = output.split("\n").find((l) => /validation failed|unknown config path/i.test(l));
    throw new StepFailure(`OpenClaw refused it: ${(refused ?? lastLine(result)).replace(/^Config validation failed:\s*/i, "").trim()}`);
  }
}

/** `{a:{b:value}}` for `a.b`. */
function nested(path: string, value: unknown): Record<string, unknown> {
  return path.split(".").reduceRight<unknown>((inner, key) => ({ [key]: inner }), value) as Record<string, unknown>;
}

export const openclawConfig: Kind<"openclaw.config"> = {
  async diff(step, ctx) {
    const found = differences(step.spec.value, await configGet(ctx, step.spec.path), step.spec.path);
    return found.length ? { holds: false, message: found.join("; ") } : { holds: true, message: `${step.spec.path} is set` };
  },
  async apply(step, ctx) {
    const { path, value } = step.spec;
    // A group of fields is merged, so what the step does not name stays; anything else is set.
    if (isObject(value)) await configWrite(ctx, ["patch", "--stdin"], JSON.stringify(nested(path, value)));
    else await configWrite(ctx, ["set", path, JSON.stringify(value), "--strict-json"]);
  },
};

type ListedPlugin = { id?: unknown; enabled?: unknown; origin?: unknown };

async function listed(ctx: Context, id: string): Promise<ListedPlugin | null> {
  const result = await cli(ctx, ["plugins", "list", "--json"], READ_MS);
  if (result.code !== 0) throw new StepFailure(`the plugins could not be listed: ${lastLine(result)}`);
  const plugins = (jsonFrom(result.stdout) as { plugins?: ListedPlugin[] }).plugins ?? [];
  return plugins.find((p) => p.id === id) ?? null;
}

export const openclawPlugin: Kind<"openclaw.plugin"> = {
  async diff(step, ctx) {
    const id = pluginId(step.spec);
    const plugin = await listed(ctx, id);
    if (!plugin) return { holds: false, message: `plugin ${id} is not installed` };
    const found: string[] = [];
    if (Boolean(plugin.enabled) !== step.spec.enabled) found.push(`plugin ${id} is turned ${plugin.enabled ? "on" : "off"}, wanted ${step.spec.enabled ? "on" : "off"}`);
    if (step.spec.config) found.push(...differences(step.spec.config, await configGet(ctx, `plugins.entries.${id}.config`), "config"));
    return found.length ? { holds: false, message: found.join("; ") } : { holds: true, message: `plugin ${id} is installed and ${step.spec.enabled ? "on" : "off"}` };
  },
  async apply(step, ctx) {
    const id = pluginId(step.spec);
    let plugin = await listed(ctx, id);
    if (!plugin) {
      if (!step.spec.package) throw new StepFailure(`plugin ${id} does not come with OpenClaw, and the step names no package to install`);
      const result = await cli(ctx, ["plugins", "install", /^(npm|clawhub):/.test(step.spec.package) ? step.spec.package : `npm:${step.spec.package}`, ...(step.spec.enabled ? [] : ["--no-enable"])], INSTALL_MS);
      logOutput(ctx, result);
      plugin = await listed(ctx, id);
      // The CLI also fails when the package is already there, so what counts is whether it is now.
      if (!plugin) {
        throw new StepFailure(
          result.code === 0
            ? `${step.spec.package} was installed, but no plugin called ${id} appeared. Set "id" to the plugin's id`
            : `${step.spec.package} could not be installed: ${lastLine(result)}`,
        );
      }
    }
    if (Boolean(plugin.enabled) !== step.spec.enabled) {
      const result = await cli(ctx, ["plugins", step.spec.enabled ? "enable" : "disable", id], WRITE_MS);
      logOutput(ctx, result);
      if (result.code !== 0) throw new StepFailure(`plugin ${id} could not be turned ${step.spec.enabled ? "on" : "off"}: ${lastLine(result)}`);
    }
    if (step.spec.config && differences(step.spec.config, await configGet(ctx, `plugins.entries.${id}.config`)).length)
      await configWrite(ctx, ["patch", "--stdin"], JSON.stringify({ plugins: { entries: { [id]: { config: step.spec.config } } } }));
  },
};
