import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exec } from "./exec.js";
import type { Diff, Exec, SettingsClient } from "./kinds/types.js";
import type { RunOptions } from "./runner.js";

/** Test helpers: a folder of files, a stand-in for the OpenClaw CLI, a stand-in for the console. */

export function folder(files: Record<string, string>, executable: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), "cc-templates-"));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content, executable.includes(name) ? { mode: 0o755 } : {});
  }
  return dir;
}

type Plugin = { id: string; enabled: boolean };

/** Answers the OpenClaw commands the kinds use, the way 2026.10.1 does, and counts the writes. */
export function fakeOpenclaw(state: { config?: Record<string, unknown>; plugins?: Plugin[]; packages?: Record<string, string>; valid?: (path: string) => boolean; busyWrites?: number; jobs?: Array<Record<string, unknown>>; mcp?: Record<string, Record<string, unknown>>; cronDown?: number } = {}) {
  const jobs = state.jobs ?? [];
  const mcp = state.mcp ?? {};
  let cronDown = state.cronDown ?? 0;
  const flag = (args: string[], name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  let busy = state.busyWrites ?? 0;
  const config = state.config ?? {};
  const plugins = state.plugins ?? [];
  const calls: string[][] = [];
  /** The box user's home, for `skills install`. `testRun` sets it. */
  const box = { home: "" };
  const get = (path: string): unknown => path.split(".").reduce<unknown>((at, key) => (at && typeof at === "object" ? (at as Record<string, unknown>)[key] : undefined), config);
  const merge = (into: Record<string, unknown>, from: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(from)) {
      if (value && typeof value === "object" && !Array.isArray(value)) merge((into[key] ??= {}) as Record<string, unknown>, value as Record<string, unknown>);
      else into[key] = value;
    }
  };
  const fail = (message: string) => ({ code: 1, stdout: JSON.stringify({ ok: false, error: { type: "cli_error", message } }), stderr: "" });
  const run: Exec = async (file, args, options) => {
    if (file !== "openclaw") return exec(file, args, options);
    calls.push(args);
    const [group, action, ...rest] = args;
    if (group === "plugins" && action === "list") return { code: 0, stdout: `[plugins] loading\n${JSON.stringify({ plugins })}`, stderr: "" };
    if (group === "plugins" && action === "install") {
      const id = state.packages?.[(rest[0] ?? "").replace(/^npm:/, "")];
      if (!id) return { code: 1, stdout: "", stderr: "npm error 404 Not Found" };
      plugins.push({ id, enabled: !rest.includes("--no-enable") });
      return { code: 0, stdout: `Installed ${id}`, stderr: "" };
    }
    if (group === "plugins" && (action === "enable" || action === "disable")) {
      const plugin = plugins.find((p) => p.id === rest[0]);
      if (!plugin) return { code: 1, stdout: "", stderr: `Plugin not found: ${rest[0]}` };
      plugin.enabled = action === "enable";
      return { code: 0, stdout: "", stderr: "" };
    }
    if (group === "skills" && action === "install") {
      // As 2026.9.9 does it: the whole target folder is replaced, and OpenClaw adds a record of its own.
      const [from = "", ...flags] = rest;
      const name = flags[flags.indexOf("--as") + 1] ?? "";
      const target = join(box.home, ".openclaw", "skills", name);
      if (!existsSync(join(from, "SKILL.md"))) return { code: 1, stdout: "", stderr: "archive is missing SKILL.md" };
      if (existsSync(target) && !flags.includes("--force")) return { code: 1, stdout: "", stderr: `Skill already exists at ${target}. Re-run with force/update.` };
      rmSync(target, { recursive: true, force: true });
      cpSync(from, target, { recursive: true });
      mkdirSync(join(target, ".openclaw"), { recursive: true });
      writeFileSync(join(target, ".openclaw", "source-origin.json"), JSON.stringify({ version: 1, source: "path", spec: from, slug: name }));
      return { code: 0, stdout: `Installed ${name} from path -> ${target}`, stderr: "" };
    }
    // The scheduler, as 2026.9.9 answers: a list with `jobs`, and an add under a key that exists changes that job.
    if (group === "cron" && cronDown > 0) {
      cronDown--;
      return { code: 1, stdout: "", stderr: "gateway closed (1006)" };
    }
    if (group === "cron" && action === "list") return { code: 0, stdout: JSON.stringify({ jobs, total: jobs.length }), stderr: "" };
    if (group === "cron" && action === "add") {
      const key = flag(rest, "declaration-key");
      const cron = flag(rest, "cron");
      const job = {
        id: `job-${jobs.length + 1}`,
        ...(key ? { declarationKey: key } : {}),
        ...(flag(rest, "session-key") ? { sessionKey: flag(rest, "session-key") } : {}),
        name: flag(rest, "name"),
        enabled: !rest.includes("--disabled"),
        schedule: cron ? { kind: "cron", expr: cron, tz: flag(rest, "tz") } : { kind: "every", everyMs: { m: 60_000, h: 3_600_000, d: 86_400_000 }[(flag(rest, "every") ?? "1m").slice(-1) as "m" | "h" | "d"] * parseInt(flag(rest, "every") ?? "1", 10) },
        sessionTarget: "isolated",
        payload: { kind: "agentTurn", message: flag(rest, "message"), toolsAllow: ["*"] },
        delivery: rest.includes("--announce") ? { mode: "announce", channel: "last" } : { mode: "none" },
      };
      const at = key ? jobs.findIndex((j) => j.declarationKey === key) : -1;
      if (at >= 0) jobs[at] = { ...job, id: jobs[at]?.id, enabled: jobs[at]?.enabled };
      else jobs.push(job);
      return { code: 0, stdout: JSON.stringify({ created: at < 0, job }), stderr: "" };
    }
    if (group === "cron" && action === "edit") {
      const job = jobs.find((j) => j.id === rest[0]);
      if (!job) return { code: 1, stdout: "", stderr: `unknown cron job id: ${rest[0]}` };
      if (flag(rest, "session-key")) job.sessionKey = flag(rest, "session-key");
      return { code: 0, stdout: JSON.stringify(job), stderr: "" };
    }
    // Saved MCP servers are in the config file, where a `${NAME}` is still a reference: `mcp show`
    // prints it filled in, as 2026.9.9 does. `set` replaces one whole and checks it.
    const configFile = () => {
      const path = join(box.home || tmpdir(), ".openclaw", "openclaw.json");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ ...config, mcp: { servers: mcp } }, null, 2));
      return path;
    };
    if (group === "config" && action === "file") return { code: 0, stdout: `Config warnings: none\n${configFile()}\n`, stderr: "" };
    if (group === "mcp" && action === "show") return { code: 0, stdout: JSON.stringify(mcp, null, 2).replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, "CC-SEC-filled-in"), stderr: "" };
    if (group === "mcp" && action === "unset") {
      delete mcp[rest[0] ?? ""];
      return { code: 0, stdout: "Removed", stderr: "" };
    }
    if (group === "mcp" && action === "set") {
      const [name = "", json = "{}"] = rest;
      const definition = JSON.parse(json) as Record<string, unknown>;
      if (typeof definition.command !== "string" && typeof definition.url !== "string") return { code: 1, stdout: "", stderr: `Config invalid after MCP set (mcp.servers.${name}: Invalid input).` };
      mcp[name] = definition;
      return { code: 0, stdout: `Saved MCP server "${name}" to openclaw.json.`, stderr: "" };
    }
    if (group === "config" && action === "get") {
      const path = rest[0] ?? "";
      if (state.valid && !state.valid(path)) return fail(`Unknown config path: ${path}. Run openclaw config schema to inspect valid paths.`);
      const value = get(path);
      return value === undefined ? fail(`Config path is valid but unset: ${path}. The runtime default applies until you set an authored value.`) : { code: 0, stdout: JSON.stringify(value, null, 2), stderr: "" };
    }
    // What 2026.9.9 says when another writer got in first.
    if (group === "config" && (action === "set" || action === "patch") && busy > 0) {
      busy--;
      return { code: 1, stdout: "", stderr: "The config file changed while this command was writing (config changed since last load), so nothing was changed. Re-run the same command to pick up the new file and try again." };
    }
    if (group === "config" && action === "set") {
      const [path = "", value = "null"] = rest;
      if (state.valid && !state.valid(path)) return { code: 1, stdout: "", stderr: `Config change declined. No settings were saved.\nConfig validation failed: ${path}: Unrecognized key\nCorrect the setting above and retry.` };
      merge(config, path.split(".").reduceRight<unknown>((inner, key) => ({ [key]: inner }), JSON.parse(value)) as Record<string, unknown>);
      return { code: 0, stdout: `Updated ${path}.`, stderr: "" };
    }
    if (group === "config" && action === "patch") {
      const patch = JSON.parse(options?.stdin ?? "{}") as { mcp?: { servers?: Record<string, Record<string, unknown>> } } & Record<string, unknown>;
      // Saved MCP servers are kept apart here; a patch merges into them as it does into the rest.
      const { mcp: patched, ...rest } = patch;
      for (const [name, definition] of Object.entries(patched?.servers ?? {})) {
        if (typeof definition.command !== "string" && typeof definition.url !== "string" && !mcp[name]) return { code: 1, stdout: "", stderr: `Config validation failed: mcp.servers.${name}: Invalid input` };
        merge((mcp[name] ??= {}), definition);
      }
      merge(config, rest);
      return { code: 0, stdout: "Applied 1 config update(s).", stderr: "" };
    }
    return { code: 2, stdout: "", stderr: `unknown command ${args.join(" ")}` };
  };
  return { exec: run, config, plugins, jobs, mcp, calls, box, writes: () => calls.filter((c) => !["list", "get", "show", "file"].includes(c[1] ?? "")) };
}

/** A console that holds settings by tool name, and accepts a change only while `granted` is true. */
export function fakeSettings(current: Record<string, Record<string, unknown>> = {}, options: { granted?: boolean } = {}) {
  const applied: Array<{ runId: string | null; stepId: string; tool: string }> = [];
  const finished: string[] = [];
  const given: string[] = [];
  const client: SettingsClient = {
    async read({ tool, values }): Promise<Diff> {
      const holds = JSON.stringify(current[tool]) === JSON.stringify(values);
      return { holds, message: holds ? `${tool} is as wanted` : `${tool} differs` };
    },
    async apply({ runId, stepId, tool, values }) {
      if (!options.granted) throw new (await import("./kinds/types.js")).StepFailure("this change needs an owner to confirm the apply in the console. Nothing was changed.");
      applied.push({ runId, stepId, tool });
      current[tool] = values;
    },
    async finish(runId) {
      finished.push(runId);
    },
    managedMcpUrl(name) {
      return `http://10.0.0.2:3940/servers/${name}/mcp`;
    },
    async giveMcpServer(name) {
      if (!options.granted) throw new (await import("./kinds/types.js")).StepFailure(`the firewall wants a code before it gives this agent the MCP server ${name}`);
      given.push(name);
    },
  };
  return { client, applied, current, finished, given };
}

export function testRun(dir: string, openclaw: ReturnType<typeof fakeOpenclaw>, settings: ReturnType<typeof fakeSettings> = fakeSettings()) {
  const restarts: number[] = [];
  openclaw.box.home = join(dir, "home");
  const options: Pick<RunOptions, "context" | "restartOpenclaw" | "stateDir"> = {
    context: { home: join(dir, "home"), workspace: join(dir, "home", "workspace"), openclaw: "openclaw", exec: openclaw.exec, settings: settings.client, runId: "run-1", vars: { note: "for Anna, sales", name: "Anna's helper", timeZone: "Europe/Lisbon" }, env: {}, retryWaitMs: 0 },
    stateDir: join(dir, "state"),
    restartOpenclaw: async () => {
      restarts.push(Date.now());
      return { ok: true };
    },
  };
  return { options, restarts };
}
