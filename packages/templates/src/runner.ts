import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { kinds } from "./kinds/index.js";
import { NeedsConfirmation, StepFailure, type Context, type Diff, type Kind, type StepFor } from "./kinds/types.js";
import type { LoadedStep, LoadedTemplate } from "./load.js";
import { makeRedact, type Redact } from "./redact.js";
import { KINDS, type KindName } from "./schema.js";
import { isObject } from "./util.js";

/**
 * The runner (docs/plans/agent-templates.md §2). For each step in order: read and compare; if it
 * does not hold, apply and compare again. It stops at the first failure, and restarts OpenClaw once
 * at the end if a step that asks for it changed something.
 *
 * - `run`: the above. Writes the state file.
 * - `check`: the diff only. Nothing is changed; every step is read.
 * - `verify`: the same reads, reported as holds or does not hold.
 */

export type Mode = "run" | "check" | "verify";
/** `unconfirmed`: a ControlClaw setting that waits for an owner to confirm the apply (only with `skipUnconfirmed`). */
export type StepStatus = "ok" | "changed" | "failed" | "would-change" | "unconfirmed";
const STATUSES: readonly string[] = ["ok", "changed", "failed", "would-change", "unconfirmed"];
/** Where a step stopped: reading what is there, applying, or reading again afterwards. */
export type StepPhase = "check" | "apply" | "recheck";

export type StepResult = {
  id: string;
  kind: KindName;
  status: StepStatus;
  message: string;
  /** The last lines of what the step ran, with anything that looks like a credential masked. */
  log: string[];
  /** Changes when the step or a file it names changes. */
  hash: string;
  at: string;
  /** For a failed step, where it failed. */
  phase?: StepPhase;
  /** The step holds because what the agent has was left as it is, on purpose. */
  kept?: true;
  /** Why it does not hold, as one of the kinds' fixed reasons (`Diff.reason`). */
  reason?: "no-conversation";
  /** The template marks this step as one it can do without: its failure did not stop the run. */
  optional?: true;
  /** With `--from`: this step was not run now; this is what an earlier run said about it. */
  carried?: true;
  /** A check that was told not to run scripts: this step's script was not run, so nothing is known about it yet. */
  later?: true;
};

export type Report = {
  template: string;
  hash: string;
  mode: Mode;
  startedAt: string;
  finishedAt: string;
  /** What this run did. Steps carried from an earlier run do not count. */
  result: "ok" | "changed" | "failed" | "would-change";
  steps: StepResult[];
  /** What a person still has to provide, by step. Names only. */
  needs: Array<{ step: string; need: string }>;
  /**
   * `pending`: a step that needs a restart changed something, and the run stopped before the end.
   * The next run that finishes does the restart.
   */
  restart: "not-needed" | "done" | "pending" | "failed";
  /** The signal that stopped the run, when one did. */
  interrupted?: string;
  /** Steps whose script or files were taken from the agent's repair folder, not from the template (repair.ts). */
  repaired?: string[];
  /** The agent has a repair folder made from an earlier version of the template's files. It was not used. */
  repairOutdated?: true;
};

export const LOG_LINES = 20;
const LOG_WIDTH = 300;

export class UnknownStep extends Error {}

export function statePath(stateDir: string, template: string): string {
  return join(stateDir, `${template}.json`);
}

function isStepResult(value: unknown): value is StepResult {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    typeof value.hash === "string" &&
    typeof value.message === "string" &&
    typeof value.at === "string" &&
    typeof value.status === "string" &&
    STATUSES.includes(value.status) &&
    typeof value.kind === "string" &&
    (KINDS as readonly string[]).includes(value.kind) &&
    Array.isArray(value.log) &&
    value.log.every((l) => typeof l === "string")
  );
}

/** The last run's report, or null when there is none or the file is not one the runner wrote. */
export function readState(stateDir: string, template: string): Report | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(statePath(stateDir, template), "utf8"));
  } catch {
    return null;
  }
  if (!isObject(raw) || raw.template !== template || !Array.isArray(raw.steps) || !raw.steps.every(isStepResult)) return null;
  if (typeof raw.restart !== "string" || !["not-needed", "done", "pending", "failed"].includes(raw.restart)) return null;
  return raw as Report;
}

function writeState(stateDir: string, report: Report): void {
  const path = statePath(stateDir, report.template);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export type RunOptions = {
  mode: Mode;
  /** Start at this step; the ones before it are not touched. */
  from?: string;
  /** Everything a kind needs except the per-step log. */
  context: Omit<Context, "log" | "template">;
  restartOpenclaw: () => Promise<{ ok: boolean; error?: string }>;
  /** Where the state file is kept. Not written when left out. */
  stateDir?: string;
  /** Run only these steps; the others keep what the last run said about them. For steps an owner confirmed later. */
  only?: string[];
  /**
   * Go on past a ControlClaw setting that no confirmed apply covers, and report it as `unconfirmed`.
   * For the run the console starts when an agent is created: the rest of the template still applies.
   */
  skipUnconfirmed?: boolean;
  /**
   * With `check`: do not run the scripts of `run` steps. Such a step is reported as one that would
   * change, marked `later`. For a preview nobody has confirmed with a code yet.
   */
  noScripts?: boolean;
  /** Masks secrets in messages and log lines. Without it, only what looks like a credential. */
  redact?: Redact;
  /** The signal that asked the run to stop, once one has. Checked after every step. */
  interrupted?: () => string | null;
  onStep?: (result: StepResult) => void;
  /** An error no kind expected. Its text is not put in the report or the state file. */
  onUnexpected?: (step: string, error: unknown) => void;
  /** The steps of this template that come from the agent's repair folder: recorded in the report. */
  repaired?: string[];
  repairOutdated?: boolean;
  now?: () => Date;
};

function kindOf<K extends KindName>(step: StepFor<K>): Kind<K> {
  return kinds[step.kind];
}

/** One step. `applied` says the step's apply ran, whether or not the step then held. */
async function one<K extends KindName>(step: StepFor<K>, options: RunOptions, template: string, redact: Redact, now: () => Date): Promise<{ result: StepResult; applied: boolean }> {
  const log: string[] = [];
  const ctx: Context = { ...options.context, template, log: (line) => void log.push(redact(line).slice(0, LOG_WIDTH)) };
  const kind = kindOf(step);
  const done = (status: StepStatus, message: string, phase?: StepPhase): StepResult => ({
    id: step.id,
    kind: step.kind,
    status,
    message: redact(message),
    log: log.slice(-LOG_LINES),
    hash: step.hash,
    at: now().toISOString(),
    ...(phase ? { phase } : {}),
    ...(step.optional ? { optional: true as const } : {}),
  });
  const failure = (error: unknown, phase: StepPhase) => {
    if (error instanceof NeedsConfirmation && options.skipUnconfirmed) return done("unconfirmed", error.message);
    if (error instanceof StepFailure) return done("failed", error.message, phase);
    options.onUnexpected?.(step.id, error);
    return done("failed", "the step stopped with an unexpected error", phase);
  };
  if (options.mode === "check" && options.noScripts && step.kind === "run") return { result: { ...done("would-change", "its script is run when the template is applied"), later: true }, applied: false };
  let before: Diff;
  try {
    before = await kind.diff(step, ctx);
  } catch (error) {
    return { result: failure(error, "check"), applied: false };
  }
  if (before.holds) return { result: { ...done("ok", before.message), ...(before.kept ? { kept: true as const } : {}) }, applied: false };
  const why = before.reason ? { reason: before.reason } : {};
  if (options.mode === "check") return { result: { ...done("would-change", before.message), ...why }, applied: false };
  if (options.mode === "verify") return { result: { ...done("failed", before.message, "check"), ...why }, applied: false };
  try {
    await kind.apply(step, ctx);
  } catch (error) {
    // The apply may have changed something before it failed. A setting nobody confirmed changed nothing.
    return { result: failure(error, "apply"), applied: !(error instanceof NeedsConfirmation) };
  }
  try {
    const after = await kind.diff(step, ctx);
    return { result: after.holds ? done("changed", after.message) : done("failed", `applied, but it still does not hold: ${after.message}`, "recheck"), applied: true };
  } catch (error) {
    return { result: failure(error, "recheck"), applied: true };
  }
}

export async function runTemplate(template: LoadedTemplate, options: RunOptions): Promise<Report> {
  const now = options.now ?? (() => new Date());
  const redact = options.redact ?? makeRedact();
  const startedAt = now().toISOString();
  const start = options.from ? template.steps.findIndex((s) => s.id === options.from) : 0;
  if (start < 0) throw new UnknownStep(`no step "${options.from}" in ${template.name}. The steps are: ${template.steps.map((s) => s.id).join(", ")}`);
  const only = options.only ? new Set(options.only) : null;
  const unknown = options.only?.find((id) => !template.steps.some((s) => s.id === id));
  if (unknown) throw new UnknownStep(`no step "${unknown}" in ${template.name}. The steps are: ${template.steps.map((s) => s.id).join(", ")}`);

  const previous = options.stateDir ? readState(options.stateDir, template.name) : null;
  // With --from, the steps before it keep what the last run said about them, if they are the same
  // steps and they held. They are marked as carried and do not count in this run's result. A step
  // that failed last time and is skipped now is left out: it was not run.
  const carried: StepResult[] = template.steps
    .filter((step, i) => i < start || (only && !only.has(step.id)))
    .flatMap((step) => previous?.steps.filter((r) => r.id === step.id && r.hash === step.hash && (r.status === "ok" || r.status === "changed")) ?? [])
    .map((r) => ({ ...r, carried: true as const }));

  const asked = new Set(template.steps.filter((s) => s.restart === "openclaw").map((s) => s.id));
  const ran: StepResult[] = [];
  let failed = false;
  let restartOwed = previous?.restart === "pending" || previous?.restart === "failed";
  let interrupted: string | null = null;
  for (const step of (template.steps.slice(start) as LoadedStep[]).filter((s) => !only || only.has(s.id))) {
    const { result, applied } = await one(step, options, template.name, redact, now);
    interrupted = options.interrupted?.() ?? null;
    if (interrupted) Object.assign(result, { status: "failed", message: `stopped by ${interrupted} before the step finished` });
    if (interrupted) delete result.phase;
    ran.push(result);
    options.onStep?.(result);
    // A step whose apply ran may have changed something even if it then failed its check.
    if (asked.has(step.id) && (result.status === "changed" || (applied && result.status === "failed"))) restartOwed = true;
    // An optional step that failed is recorded and the run goes on; it is not the run's failure.
    if (result.status === "failed" && (!result.optional || interrupted)) {
      failed = true;
      if (options.mode === "run" || interrupted) break;
    }
  }

  let restart: Report["restart"] = "not-needed";
  if (options.mode === "run" && restartOwed) {
    if (failed) restart = "pending";
    else {
      const done = await options.restartOpenclaw();
      restart = done.ok ? "done" : "failed";
      if (!done.ok) failed = true;
    }
  }

  // A run that finished ends the owner's confirmed apply for this agent. A run that stopped keeps
  // it, so `--from` can go on. Best effort: the grant also ends by itself.
  if (options.mode === "run" && !failed && options.context.runId && template.steps.some((s) => s.kind === "controlclaw.setting"))
    await options.context.settings.finish(options.context.runId).catch(() => undefined);

  const report: Report = {
    template: template.name,
    hash: template.hash,
    mode: options.mode,
    startedAt,
    finishedAt: now().toISOString(),
    result: failed ? "failed" : ran.some((r) => r.status === "would-change") ? "would-change" : ran.some((r) => r.status === "changed") ? "changed" : "ok",
    // In the template's order, whichever of them ran now.
    steps: [...carried, ...ran].sort((a, b) => template.steps.findIndex((s) => s.id === a.id) - template.steps.findIndex((s) => s.id === b.id)),
    needs: template.steps.flatMap((s) => s.needs.map((need) => ({ step: s.id, need }))),
    restart,
    ...(interrupted ? { interrupted } : {}),
    ...(options.repaired?.length ? { repaired: options.repaired.filter((id) => template.steps.some((s) => s.id === id)) } : {}),
    ...(options.repairOutdated ? { repairOutdated: true as const } : {}),
  };
  if (options.mode === "run" && options.stateDir) writeState(options.stateDir, report);
  return report;
}

/** The summary line under the steps: what this run did, and how many steps it left as they were. */
export function summary(report: Report): string {
  const ran = report.steps.filter((r) => !r.carried);
  const count = (status: StepStatus) => ran.filter((r) => r.status === status).length;
  const kept = report.steps.length - ran.length;
  const keptText = kept ? ` (${kept} before it kept from the last run)` : "";
  if (report.mode === "check") return `${count("would-change")} of ${ran.length} would change${count("failed") ? `, ${count("failed")} could not be read` : ""}${keptText}`;
  if (report.mode === "verify") return `${count("ok")} of ${ran.length} hold${keptText}`;
  const optionalFailed = ran.filter((r) => r.status === "failed" && r.optional).length;
  const parts = [`${count("ok")} ok`, `${count("changed")} changed`, ...(count("failed") - optionalFailed ? [`${count("failed") - optionalFailed} failed`] : []), ...(optionalFailed ? [`${optionalFailed} optional failed`] : []), ...(count("unconfirmed") ? [`${count("unconfirmed")} waiting for an owner to confirm`] : [])];
  const restart = { "not-needed": "", done: ". OpenClaw was restarted", pending: ". OpenClaw still needs a restart, done when the run finishes", failed: ". OpenClaw could not be restarted" }[report.restart];
  return `${parts.join(", ")}${keptText}${restart}`;
}

/**
 * What the console is told about a run: each step's id, kind and status with a fixed message, and
 * the names of what a person still has to provide. Nothing a step printed and no value from the box.
 */
export type PublicReport = {
  template: string;
  hash: string;
  mode: Mode;
  result: Report["result"];
  at: string;
  restart: Report["restart"];
  steps: Array<{ id: string; kind: KindName; status: StepStatus; message: string }>;
  needs: Report["needs"];
  /** Ids of the steps that ran from the agent's repair folder. */
  repaired?: string[];
  repairOutdated?: true;
};

const PUBLIC_FAILURE: Record<StepPhase, string> = { check: "could not be checked", apply: "could not be applied", recheck: "applied, but it does not hold" };

/** What the console is told about a script step that a check did not run. */
export const CHECKED_WHEN_APPLIED = "checked when applied";

/** What the console is told about a job that is there and whose answer OpenClaw does not deliver. */
export const NO_CONVERSATION = "has no conversation to deliver to";

export function publicMessage(result: Pick<StepResult, "status" | "phase" | "kept" | "later" | "reason">, mode: Mode): string {
  if (result.status === "ok") return result.kept ? "kept as it is" : "holds";
  if (result.reason === "no-conversation" && (result.status === "would-change" || (result.status === "failed" && result.phase === "check"))) return NO_CONVERSATION;
  if (result.status === "changed") return "changed";
  if (result.status === "would-change") return result.later ? CHECKED_WHEN_APPLIED : "would change";
  if (result.status === "unconfirmed") return "an owner has to confirm";
  if (mode === "verify" && result.phase === "check") return "does not hold";
  return PUBLIC_FAILURE[result.phase ?? "apply"];
}

export function publicReport(report: Report): PublicReport {
  return {
    template: report.template,
    hash: report.hash,
    mode: report.mode,
    result: report.result,
    at: report.finishedAt,
    restart: report.restart,
    steps: report.steps.map((r) => ({ id: r.id, kind: r.kind, status: r.status, message: report.interrupted && r.status === "failed" && !r.phase ? "stopped" : publicMessage(r, report.mode) })),
    needs: report.needs,
    ...(report.repaired?.length ? { repaired: report.repaired } : {}),
    ...(report.repairOutdated ? { repairOutdated: true as const } : {}),
  };
}
