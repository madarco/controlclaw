import { lstatSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { CAPTURE_CONFIG_PATHS } from "./ids.js";
import { cli, configGet, jsonFrom, type Cli } from "./kinds/openclaw.js";
import type { Context } from "./kinds/types.js";
import type { LoadedTemplate } from "./load.js";
import type { Redact } from "./redact.js";
import { readState, runTemplate, type RunOptions } from "./runner.js";
import { namesSecret } from "./secrets.js";

/**
 * `cc-runbook probe`: what a Final check may ask this agent (docs/plans/template-ai-sessions.md).
 *
 * A coding agent on the firewall asks, one verb at a time, and reads the answers; its provider
 * reads them too. So every verb only reads, takes at most one argument that is checked against a
 * list or against the template, and returns no text of a workspace file, no plugin settings, and
 * nothing a script printed: a step's message and its log lines stay on the agent, because whatever
 * runs on the agent can write them and the model would read them as instructions. What is left
 * that the agent's own software can still word is short: names of skills, plugins and scheduled
 * jobs, and the values of a few settings. Every answer goes through the runner's masking.
 *
 * The two verbs that are not here (`health`, `model`) are the vm-agent's own.
 */

export const PROBE_VERBS = ["state", "readme", "steps", "verify", "plugins", "skills", "config", "file", "tool", "schedule"] as const;
export type ProbeVerb = (typeof PROBE_VERBS)[number];
export const PROBE_MAX_CHARS = 20_000;
const README_MAX_CHARS = 8_000;
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,40}$/;
/** Parts of OpenClaw's config `config` never answers for, also when a template's own step sets something there: they hold credentials, accounts and commands. */
export const CONFIG_DENIED_ROOTS = ["plugins", "mcp", "channels", "gateway", "auth", "env", "models", "secrets", "hooks"] as const;
/** The same anywhere in a path: a skill's or a server's `env` and `headers` are where its credentials are. */
const CONFIG_DENIED_PARTS = ["env", "headers", "auth"];
const NAME_MAX = 120;

export type ProbeBox = Pick<Context, "home" | "workspace"> & Cli;
export type ProbeOptions = { box: ProbeBox; stateDir: string; redact: Redact; run: Pick<RunOptions, "context" | "restartOpenclaw" | "stateDir" | "redact"> };
export type ProbeAnswer = { ok: boolean; text: string };

export function isProbeVerb(value: unknown): value is ProbeVerb {
  return typeof value === "string" && (PROBE_VERBS as readonly string[]).includes(value);
}

/** Workspace paths a `file` or `line` step of the template names: the only files `file` answers about. */
export function probeFiles(template: LoadedTemplate): string[] {
  const paths = template.steps.flatMap((s) => (s.kind === "file" ? [s.spec.path] : s.kind === "line" ? [s.spec.file] : []));
  return [...new Set(paths)].sort();
}

async function ask(box: Cli, args: string[]): Promise<unknown> {
  try {
    const result = await cli(box, args, 60_000);
    return result.code === 0 ? jsonFrom(result.stdout) : null;
  } catch {
    return null;
  }
}

function list(raw: unknown, key: string): Array<Record<string, unknown>> {
  const found = Array.isArray(raw) ? raw : Array.isArray((raw as Record<string, unknown> | null)?.[key]) ? ((raw as Record<string, unknown>)[key] as unknown[]) : [];
  return found.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object");
}

/** A name as OpenClaw lists it: one line, bounded. It is still the agent's own word. */
const text = (value: unknown): string => (typeof value === "string" ? value : value === undefined || value === null ? "" : String(value)).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, NAME_MAX);

/**
 * The settings `config` answers for: the ones Save as template reads and the ones the template's
 * own steps set, outside the denied roots, and never one whose name is a credential's
 * (`tools.web.search.apiKey`, `skills.entries.crm.apiKey`, `talk.apiKey`, `cron.webhookToken`).
 */
export function probeConfigPaths(template: LoadedTemplate): string[] {
  const allowed = (path: string) => !(CONFIG_DENIED_ROOTS as readonly string[]).includes(path.split(".")[0] ?? "") && !path.split(".").some((part) => namesSecret(part) || CONFIG_DENIED_PARTS.includes(part));
  return [...new Set([...CAPTURE_CONFIG_PATHS, ...template.steps.flatMap((s) => (s.kind === "openclaw.config" ? [s.spec.path] : []))])].filter(allowed).sort();
}

function onPath(name: string, home: string): string | null {
  // The agent's own PATH, and where a template installs for the agent's user (`~/.local/bin`): the
  // service that asks does not have a login shell's PATH.
  for (const dir of [...new Set([...(process.env.PATH ?? "").split(delimiter).filter(Boolean), join(home, ".local", "bin")])]) {
    const stat = lstatSync(join(dir, name), { throwIfNoEntry: false });
    // A link is followed by the shell too; whether it is there is all this says.
    if (stat && (stat.isFile() || stat.isSymbolicLink())) return join(dir, name);
  }
  return null;
}

export async function probe(template: LoadedTemplate, verb: string, arg: string | undefined, opts: ProbeOptions): Promise<ProbeAnswer> {
  const done = (answer: string, ok = true): ProbeAnswer => ({ ok, text: opts.redact(answer).slice(0, PROBE_MAX_CHARS) });
  if (!isProbeVerb(verb)) return done(`Unknown command. One of: ${PROBE_VERBS.join(", ")}, health, model.`, false);
  if (arg !== undefined && verb !== "config" && verb !== "file" && verb !== "tool") return done(`${verb} takes no argument.`, false);
  switch (verb) {
    case "state": {
      const state = readState(opts.stateDir, template.name);
      if (!state) return done("No run of this template is recorded on this agent.", false);
      // Ids and statuses only. A step's message and log are what its script printed.
      const steps = state.steps.map((s) => ({ id: s.id, kind: s.kind, status: s.status, ...(s.phase ? { phase: s.phase } : {}), ...(s.optional ? { optional: true } : {}), ...(s.kept ? { kept: true } : {}), at: s.at }));
      return done(JSON.stringify({ template: state.template, mode: state.mode, result: state.result, finishedAt: state.finishedAt, restart: state.restart, steps }, null, 2));
    }
    case "readme": {
      try {
        const stat = lstatSync(join(template.dir, "README.md"));
        if (!stat.isFile()) throw new Error("not a file");
        return done(readFileSync(join(template.dir, "README.md"), "utf8").slice(0, README_MAX_CHARS));
      } catch {
        return done("This template has no README.md.", false);
      }
    }
    case "steps":
      return done(JSON.stringify({
        template: template.name,
        description: template.description,
        steps: template.steps.map((s) => ({ id: s.id, kind: s.kind, title: s.title, optional: s.optional, needs: s.needs, ...(s.kind === "file" ? { path: s.spec.path, ifMissing: s.spec.ifMissing } : {}), ...(s.kind === "line" ? { file: s.spec.file } : {}), ...(s.kind === "openclaw.config" ? { path: s.spec.path } : {}), ...(s.kind === "openclaw.skill" ? { name: s.spec.name } : {}), ...(s.kind === "controlclaw.setting" ? { tool: s.spec.tool } : {}) })),
        // The names of the secrets a person adds are in `needs`; a to-do item is its words and where it is done.
        todo: template.todo.map((t) => ({ id: t.id, title: t.title, why: t.why, go: t.go, optional: t.optional })),
      }, null, 2));
    case "verify": {
      const report = await runTemplate(template, { ...opts.run, mode: "verify", skipUnconfirmed: true });
      return done(JSON.stringify({ result: report.result, steps: report.steps.map((s) => ({ id: s.id, kind: s.kind, status: s.status, ...(s.phase ? { phase: s.phase } : {}), ...(s.optional ? { optional: true } : {}) })) }, null, 2));
    }
    case "plugins": {
      const listed = await ask(opts.box, ["plugins", "list", "--json"]);
      if (!listed) return done("OpenClaw did not list its plugins.", false);
      // Names and states only: a plugin's settings hold account names and credentials.
      return done(JSON.stringify(list(listed, "plugins").map((p) => ({ id: text(p.id), origin: text(p.origin), enabled: p.enabled !== false })), null, 2));
    }
    case "skills": {
      const listed = await ask(opts.box, ["skills", "list", "--json"]);
      if (!listed) return done("OpenClaw did not list its skills.", false);
      return done(JSON.stringify(list(listed, "skills").map((s) => ({ name: text(s.name), source: text(s.source), ...(typeof s.enabled === "boolean" ? { enabled: s.enabled } : {}), ...(typeof s.eligible === "boolean" ? { eligible: s.eligible } : {}) })), null, 2));
    }
    case "config": {
      const allowed = probeConfigPaths(template);
      if (!arg || !allowed.includes(arg)) return done(`config takes one of: ${allowed.join(", ")}`, false);
      try {
        const value = await configGet(opts.box, arg);
        if (value === undefined) return done("Not set.");
        // A single value only. A list or a group is said to be one, with its size, and not shown.
        if (value === null || typeof value === "boolean" || typeof value === "number") return done(JSON.stringify(value));
        if (typeof value === "string") return done(JSON.stringify(text(value)));
        return done(Array.isArray(value) ? `Set: a list of ${value.length}.` : `Set: a group of ${Object.keys(value as object).length} values.`);
      } catch {
        return done("OpenClaw did not answer for that setting.", false);
      }
    }
    case "file": {
      const allowed = probeFiles(template);
      if (!arg || !allowed.includes(arg)) return done(allowed.length ? `file takes one of: ${allowed.join(", ")}` : "This template names no workspace file.", false);
      const stat = lstatSync(join(opts.box.workspace, arg), { throwIfNoEntry: false });
      if (!stat) return done(JSON.stringify({ path: arg, exists: false }));
      // Never the text: a workspace file is the agent's own, and can hold anything.
      return done(JSON.stringify({ path: arg, exists: true, kind: stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "folder" : "file", bytes: stat.size, writtenAt: stat.mtime.toISOString() }));
    }
    case "tool": {
      if (!arg || !TOOL_NAME.test(arg)) return done("tool takes a command's name, such as gh.", false);
      // Whether it is there, not what it does: nothing a model names is run.
      const found = onPath(arg, opts.box.home);
      return done(JSON.stringify({ name: arg, onPath: !!found, ...(found ? { path: found } : {}) }));
    }
    case "schedule": {
      const listed = await ask(opts.box, ["cron", "list", "--all", "--json"]);
      if (!listed) return done("OpenClaw did not list its scheduled jobs.", false);
      return done(JSON.stringify(list(listed, "jobs").map((j) => {
        const schedule = (j.schedule ?? {}) as Record<string, unknown>;
        return { name: text(j.name) || text(j.id), enabled: j.enabled !== false, ...(text(schedule.expr) || text(j.cron) ? { cron: text(schedule.expr) || text(j.cron) } : {}), ...(text(schedule.tz) || text(j.tz) ? { timeZone: text(schedule.tz) || text(j.tz) } : {}) };
      }), null, 2));
    }
  }
}
