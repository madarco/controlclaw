import type { KindName, Specs } from "../schema.js";
import type { LoadedStep } from "../load.js";
import { isObject, shown } from "../util.js";

export type ExecResult = { code: number; stdout: string; stderr: string };
export type Exec = (file: string, args: string[], options?: { timeoutMs?: number; stdin?: string; cwd?: string; env?: Record<string, string> }) => Promise<ExecResult>;

/** Exit codes that mean the command did not run to an answer: stopped at its timeout, not found, not runnable, interrupted. */
export const EXIT_TIMEOUT = 124;
export const EXIT_NOT_RUNNABLE = 126;
export const EXIT_NOT_FOUND = 127;
export const EXIT_INTERRUPTED = 130;

/**
 * ControlClaw settings, read and changed through the firewall's gate (`settings-client.ts`). A read
 * answers whether the step's values already hold for this agent; a change is accepted only while
 * an owner's confirmed apply covers it.
 */
export interface SettingsClient {
  read(input: { tool: string; values: Record<string, unknown> }): Promise<Diff>;
  apply(input: { runId: string | null; template: string; stepId: string; tool: string; values: Record<string, unknown> }): Promise<void>;
  /** Tells the console the run is over, so the confirmed apply ends for this agent. */
  finish(runId: string): Promise<void>;
  /**
   * Asks the firewall to give this agent the organization's MCP server of that name (an
   * `openclaw.mcp` step with `managed: true`). The firewall gives it under this run's confirmed
   * apply, or while nobody is approved to get codes; otherwise it refuses with what to do.
   */
  giveMcpServer(name: string): Promise<void>;
  /** The address of this agent's firewall gate for that server (`http://<firewall>:3940/servers/<name>/mcp`); null with no firewall. */
  managedMcpUrl(name: string): string | null;
}

export type Context = {
  /** The box user's home, for `~/`. */
  home: string;
  /** The agent's workspace: a relative `path` or `file` is inside it. */
  workspace: string;
  /** The OpenClaw CLI. */
  openclaw: string;
  exec: Exec;
  settings: SettingsClient;
  template: string;
  /** The apply the owner confirmed, when this run is part of one. */
  runId: string | null;
  /**
   * What is known about this agent, for a `file` step with `fill: true` and for scripts
   * (`CC_AGENT_NOTE`, `CC_AGENT_NAME`). Text a person typed: it is put into file content or the
   * environment, never into a command line.
   */
  vars: AgentVars;
  /** Extra environment for the OpenClaw CLI and for scripts (the proxy CA on a secured box). */
  env: Record<string, string>;
  /**
   * Set when the console's skills directory is installing a skill (`cc-runbook skill`): the skill's
   * id and version there. The install record then says the organization installed it, and an
   * untouched earlier copy is replaced whoever installed it. A template's own run never has this.
   */
  skillRecord?: {
    id: string;
    version: string;
    /**
     * A copy the organization installed and that was changed on this agent is replaced too. Only when a
     * person was told so in the confirmation message, or when the agent puts back the version its own
     * record names. Never a folder that is not the organization's by its record.
     */
    replaceChanged?: boolean;
    /**
     * The on/off switch of the skill is left as it is on this agent: an update or a put back of a skill
     * the agent already has brings files, and does not switch back on what someone switched off here.
     */
    keepSwitch?: boolean;
    /**
     * A put back: the files are written only over a copy whose record still names this hash as the one
     * that was installed. Looked at when the step writes, not before: a newer version that landed in
     * between has another hash in its record, and stays.
     */
    onlyOverRecord?: string;
  };
  /**
   * Set when the console's shared notes are put on this agent (`cc-runbook notes`): the set's id and
   * version there, the id the version is fetched by, and which file is the one always loaded. The
   * agent's record of the set then says the organization gave it.
   */
  notesRecord?: { id: string; version: string; payload: string; always: string | null };
  /** Where shared notes are and what writes them (`notes-folder.ts`). Left out, the real box's. Tests set it. */
  notes?: { root: string; helper: string[] };
  /** How long to wait before a write OpenClaw asked to have repeated. Tests set it to 0. */
  retryWaitMs?: number;
  /** Output of what a step ran, for the state file's last log lines. */
  log: (line: string) => void;
};

/** A failure whose message is written for a person. Anything else is reported as unexpected. */
export class StepFailure extends Error {}

export { cleanVar, fillVars, type AgentVars } from "../ids.js";
import type { AgentVars } from "../ids.js";

/** An IANA time zone this runtime knows, or UTC. */
export function cleanTimeZone(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_+\-/]{1,64}$/.test(value)) return "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return value;
  } catch {
    return "UTC";
  }
}

/**
 * A setting change that no confirmed apply covers. A run started by the console at create goes on
 * past it and reports the step as waiting for an owner; a run by hand stops, as for any failure.
 */
export class NeedsConfirmation extends StepFailure {}

/** What is there, compared with the step. `message` says what holds or what differs. */
export type Diff = {
  holds: boolean;
  message: string;
  /** It holds because what is there was left alone on purpose (a skill the agent changed), not because it matches. */
  kept?: true;
  /**
   * Why it does not hold, when the reason is one the console may show: a fixed word, never text
   * from the box. `no-conversation`: a scheduled job that is to send its answer and is tied to no
   * conversation, so OpenClaw never delivers it.
   */
  reason?: "no-conversation";
};

export type StepFor<K extends KindName> = LoadedStep & { kind: K; spec: Specs[K] };

/**
 * A step kind. `diff` reads what is there and compares it with the step, changing nothing. `apply`
 * makes the difference good and throws a `StepFailure` with a readable message when it cannot. The
 * runner calls `diff` again after `apply`: a step is `changed` only if it then holds.
 */
export interface Kind<K extends KindName> {
  diff(step: StepFor<K>, ctx: Context): Promise<Diff>;
  apply(step: StepFor<K>, ctx: Context): Promise<void>;
}

/** The last line a command printed, without colours. */
export function lastLine(result: ExecResult): string {
  const text = (result.stderr.trim() || result.stdout.trim()).replace(/\x1b\[[0-9;]*m/g, "");
  return text.split("\n").filter((l) => l.trim()).pop()?.trim() ?? `exit code ${result.code}`;
}

/** Everything a command printed goes to the step's log. */
export function logOutput(ctx: Pick<Context, "log">, result: ExecResult): void {
  for (const line of `${result.stdout}\n${result.stderr}`.split("\n")) if (line.trim()) ctx.log(line);
}

/**
 * Whether `current` has what `wanted` asks for. A group of fields is a subset, also inside a list:
 * the keys the step names must match, in any order, and other keys may be there. A list must have
 * the same items in the same order. Anything else must be equal.
 */
export function matches(wanted: unknown, current: unknown): boolean {
  if (isObject(wanted)) return isObject(current) && Object.entries(wanted).every(([key, value]) => matches(value, current[key]));
  if (Array.isArray(wanted)) return Array.isArray(current) && current.length === wanted.length && wanted.every((item, i) => matches(item, current[i]));
  return wanted === current;
}

/**
 * Where `current` differs from `wanted`, as readable lines. Groups of fields are compared key by
 * key and only for the keys the step names: a template adds and corrects, it never removes.
 */
export function differences(wanted: unknown, current: unknown, path = ""): string[] {
  const name = path || "value";
  if (isObject(wanted)) {
    // A group the step asks for must be there, even an empty one.
    if (!isObject(current)) return [`${name} is ${current === undefined ? "not set" : shown(JSON.stringify(current))}, wanted ${shown(JSON.stringify(wanted))}`];
    return Object.entries(wanted).flatMap(([key, value]) => differences(value, current[key], path ? `${path}.${key}` : key));
  }
  if (matches(wanted, current)) return [];
  return [`${name} is ${current === undefined ? "not set" : shown(JSON.stringify(current))}, wanted ${shown(JSON.stringify(wanted))}`];
}
