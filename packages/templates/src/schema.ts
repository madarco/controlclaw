import { z } from "zod";
import { HIDDEN_CHARACTERS, scheduleKey, MCP_NAME, configRootKind, MCP_PLACEHOLDER, MCP_REFERENCE, TEMPLATE_SCHEDULES_MAX, SCHEDULE_EVERY_MIN_MS, SCHEDULE_MESSAGE_MAX, SCHEDULE_NAME, cronDays, cronMinGapMinutes, cronMinutesOfDay, everyMs, isOpenclawJob, secretNameProblem } from "./ids";
import { looksSecret, namesSecret, randomLooking, secretFields, secretInText, tokenShapeIn } from "./secrets";
import { BUILTIN_SKILL_NAMES, carriedNotesFolder, carriedSkillFolder, SKILL_NAME } from "./skill-names";
import { isObject, shown } from "./util";

/**
 * The `template.yaml` schema (docs/plans/agent-templates.md). A template and a bundle have the same
 * shape. This file imports nothing from a box, so the console can validate a template with it too.
 *
 * Every problem is reported with the step id and the field in plain words, and all of them at once:
 * the runner validates the whole file, and every bundle, before any step runs.
 */

export const KINDS = ["openclaw.plugin", "openclaw.config", "openclaw.skill", "openclaw.notes", "openclaw.schedule", "openclaw.mcp", "controlclaw.setting", "file", "line", "run"] as const;
export type KindName = (typeof KINDS)[number];

const json: z.ZodType<Json> = z.lazy(() => z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(json), z.record(z.string(), json)]));
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** A path inside the template folder: relative, and no `..` on the way. */
const inFolder = z
  .string()
  .min(1)
  .refine((p) => !p.startsWith("/") && !p.startsWith("~") && !p.split(/[\\/]/).includes(".."), "must be a path inside the template folder");

/**
 * Where a `file` or `line` step writes: a file in the agent's workspace, and nowhere else. That is an
 * allow-list on purpose. Under the home folder there are too many files that something runs or
 * trusts by itself (a shell's start-up files, systemd units, `~/.npmrc`, `~/.gitconfig`,
 * `~/.local/bin`, OpenClaw's own files) for a list of forbidden ones to be complete. A file anywhere
 * else is written by a `run` step, which the person who confirms reads as a script.
 *
 * The path is plain: relative, every part a real name. No `~`, no `.` or `..` part, no empty part
 * (`a//b`), no backslash. The runner checks again on the resolved path, so a link inside the
 * workspace that leads out of it is refused too (`kinds/files.ts`).
 */
export function workspacePathProblem(path: string): string | null {
  const elsewhere = "A file anywhere else is written by a run step, which is shown as a script to the person who confirms";
  if (path.startsWith("~") || path.startsWith("/") || /^[A-Za-z]:/.test(path)) return `must be a file in the agent's workspace, like SOUL.md or notes/plan.md. ${elsewhere}`;
  if (path.includes("\\") || path.includes("\0")) return "must be a plain path with / between its parts";
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return `must be a plain path inside the agent's workspace: no "..", no "." and no empty part. ${elsewhere}`;
  return null;
}

const target = z.string().min(1).superRefine((path, ctx) => {
  const problem = workspacePathProblem(path);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});

/** The plugin id a package installs as, when the step does not say: `@openclaw/brave-search@1.2` is `brave-search`. */
export function pluginId(spec: { id?: string; package?: string }): string {
  if (spec.id) return spec.id;
  const name = (spec.package ?? "").replace(/^(npm|clawhub):/, "").replace(/^@[^/]+\//, "");
  return name.replace(/@[^@]*$/, "") || name;
}

const pluginSpec = z
  .strictObject({
    /** The plugin's id in OpenClaw. Left out, it is the last part of the package name. No dots: it is part of a config path. */
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/i, "must be a plugin id (letters, digits, - and _)").optional(),
    /** The npm package, or `clawhub:<package>` for one from ClawHub. Left out for a plugin that ships with OpenClaw. */
    package: z.string().regex(/^(npm:|clawhub:)?(@[a-z0-9._-]+\/)?[a-z0-9._-]+(@[a-z0-9._-]+)?$/i, "must be a package name, like @openclaw/voice-call or clawhub:name").optional(),
    enabled: z.boolean().default(true),
    config: z.record(z.string(), json).optional(),
  })
  .refine((s) => s.id || s.package, "needs an id or a package")
  .refine((s) => s.id || !s.package || !pluginId(s).includes("."), "needs an id: the package name has a dot, so the plugin's id cannot be worked out from it");

const configSpec = z.strictObject({
  // Starts with a letter, a digit or _: never with a dash, which the OpenClaw CLI would read as an option.
  path: z
    .string()
    .regex(/^[A-Za-z0-9_][A-Za-z0-9_-]*(\.[A-Za-z0-9_@/:-]+)*$/, "must be a config path like agents.defaults.thinkingDefault")
    // A part of the config that has a kind of its own is written by that kind and by nothing else:
    // through here it would pass none of that kind's rules (an MCP server at any address, with any header).
    .refine((path) => configRootKind(path) === null, { error: (issue) => `is in a part of OpenClaw's config that the ${configRootKind(String(issue.input))} step sets. Use that step` }),
  value: json.refine((v) => v !== null, "cannot be null: a template never removes a value"),
});

/**
 * A skill in OpenClaw's managed folder (docs/plans/skills-directory.md). With `from`, the skill is a
 * folder carried in the template. Without it, `enabled: false` switches a skill off, and a bare name
 * is a skill from the directory, which the console puts in the template when it applies it.
 */
const skillSpec = z
  .strictObject({
    // The name is a key in OpenClaw's config, so not one every object has (`constructor`).
    name: z.string().regex(SKILL_NAME, "must be a skill name (lowercase letters, digits and dashes)").refine((name) => !(name in {}), "cannot be used as a skill name"),
    from: inFolder.optional(),
    enabled: z.boolean().default(true),
  })
  // One place for a carried skill, so the checks, the limits and what the owner is shown agree.
  .refine((s) => s.from === undefined || s.from.replace(/^(\.\/)+/, "").replace(/\/+$/, "") === carriedSkillFolder(s.name), { message: "must be files/skills/<name>, the folder a template keeps this skill in", path: ["from"] })
  // Switching one of ours off is fine. Installing another skill under its name is not.
  .refine((s) => s.from === undefined || !BUILTIN_SKILL_NAMES.includes(s.name), { message: "is the name of a skill that comes with every agent. A template cannot install its own under that name; give yours another name", path: ["name"] });

/**
 * A set of shared notes in the agent's notes folder (docs/plans/shared-notes.md): Markdown its memory
 * search reads. With `from`, the set is a folder carried in the template. A bare name is one of the
 * console's sets, which the console puts in the template when it applies it.
 */
const notesSpec = z
  .strictObject({
    // The set's folder on the agent. Not `_…`, and not a name every object has.
    set: z.string().regex(SKILL_NAME, "must be a name for the set (lowercase letters, digits and dashes)").refine((set) => !(set in {}) && !set.startsWith("_"), "cannot be used as a set's name"),
    from: inFolder.optional(),
  })
  .refine((s) => s.from === undefined || s.from.replace(/^(\.\/)+/, "").replace(/\/+$/, "") === carriedNotesFolder(s.set), { message: "must be files/notes/<set>, the folder a template keeps this set in", path: ["from"] });

/**
 * A scheduled job in OpenClaw's own scheduler (docs/plans/template-schedule-mcp-steps.md): a message
 * the agent is given at a cron time or every so often. Nothing else a job can be: a job with a
 * command, a script or a webhook runs code or sends the answer elsewhere, and stays a `run` step.
 */
const CRON_FIELD = /^[0-9A-Za-z*/,?#-]+$/;
const scheduleSpec = z
  .strictObject({
    name: z.string().regex(SCHEDULE_NAME, "must be a job's name: one line of letters, digits, spaces and dashes, at most 60 characters").refine((name) => name === name.trim() && /[a-z0-9]/i.test(name), "must be a job's name").refine((name) => !isOpenclawJob(name), "is the name of one of OpenClaw's own jobs"),
    /** Five fields: minute, hour, day of the month, month, day of the week. */
    cron: z.string().refine((c) => c.trim().split(/\s+/).length === 5 && c.trim().split(/\s+/).every((f) => CRON_FIELD.test(f)), "must be five cron fields, like 0 8 * * *")
      .transform((c) => c.trim().split(/\s+/).join(" "))
      // The same floor as `every`: a job is a turn of the agent, with its tools and its cost.
      .refine((c) => cronMinGapMinutes(c) !== null, "must be minutes and hours a template can read: numbers, lists, ranges and steps, like 0 8 * * * or */15 9-17 * * 1-5")
      .refine((c) => (cronMinGapMinutes(c) ?? 5) >= SCHEDULE_EVERY_MIN_MS / 60_000, "runs more often than every 5 minutes")
      .optional(),
    /** An interval: `30m`, `2h`, `1d`. */
    every: z.string().refine((e) => everyMs(e) !== null, "must be an interval like 30m, 2h or 1d").refine((e) => (everyMs(e) ?? 0) >= SCHEDULE_EVERY_MIN_MS || everyMs(e) === null, "must be at least 5m").optional(),
    /** An IANA zone for `cron`. Left out: the zone the agent was created in. */
    timeZone: z.string().regex(/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/, "must be a time zone like Europe/Rome").optional(),
    message: z.string().refine((m) => m.trim().length > 0, "is empty").refine((m) => m.length <= SCHEDULE_MESSAGE_MAX, "must be at most 2,000 characters").refine((m) => !HIDDEN_CHARACTERS.test(m), "has a character that cannot be seen"),
    deliver: z.enum(["announce", "none"]).default("announce"),
    enabled: z.boolean().default(true),
  })
  .refine((s) => (s.cron === undefined) !== (s.every === undefined), "needs a time: cron or every, and not both")
  .refine((s) => s.timeZone === undefined || s.cron !== undefined, { message: "is only for cron", path: ["timeZone"] });

/**
 * An MCP server in OpenClaw's config (`mcp.servers.<name>`): an address the agent sends requests to
 * and takes tools from, or a command OpenClaw starts as the agent's user. A header or an `env` value
 * may refer to a secret as `${NAME}`; the step then names it in `needs`.
 */
const HEADER_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const text = (max: number) => z.string().min(1).max(max).refine((v) => !/[\r\n\0]/.test(v) && !HIDDEN_CHARACTERS.test(v), "must be one line of plain text");
const toolNames = z.array(z.string().regex(/^[A-Za-z0-9_.*:-]{1,80}$/, "must be a tool's name, or one with *")).min(1).max(100);
const mcpSpec = z
  .strictObject({
    // The name is a key in OpenClaw's config, so not one every object has (`constructor`).
    name: z.string().regex(MCP_NAME, "must be a server name (letters, digits, dashes and _)").refine((name) => !(name in {}), "cannot be used as a server name").refine((name) => !name.startsWith("controlclaw-"), "starts with controlclaw-, which is for ControlClaw's own servers"),
    url: z
      .string()
      .max(500)
      .refine(httpsUrl, "must be an https address with no user name or password in it, like https://mcp.example.com/mcp")
      .refine(publicUrl, "must be an address on the internet, not this machine or a private network")
      .refine(noReference, "cannot have a ${NAME} in it: a secret goes in a header")
      .optional(),
    transport: z.enum(["streamable-http", "sse"]).optional(),
    headers: z.record(z.string().regex(HEADER_NAME, "must be a header's name"), text(500)).optional(),
    command: z.string().regex(/^[A-Za-z0-9_.@+/-]{1,200}$/, "must be a program's name or path, with no spaces").refine((c) => !c.startsWith("-"), "must be a program's name or path").optional(),
    args: z.array(text(500).refine(noReference, "cannot have a ${NAME} in it: a secret goes in env")).max(40).optional(),
    env: z.record(z.string().regex(ENV_NAME, "must be an environment variable's name"), text(500)).optional(),
    tools: z.strictObject({ include: toolNames.optional(), exclude: toolNames.optional() }).optional(),
    /** Seconds one request may take. */
    timeout: z.number().int().min(1).max(600).optional(),
    /**
     * The organization's own server of this name, from Integrations (docs/plans/mcp-servers.md): the
     * firewall gives it and signs in for it, so the step carries nothing but the name.
     */
    managed: z.literal(true).optional(),
    enabled: z.boolean().default(true),
  })
  .refine((s) => !s.managed || /^[a-z0-9][a-z0-9-]{0,39}$/.test(s.name), { message: "must be the name of one of the organization's MCP servers: lower-case letters, digits and dashes", path: ["name"] })
  .refine((s) => !s.managed || (s.url === undefined && s.command === undefined && s.transport === undefined && s.headers === undefined && s.args === undefined && s.env === undefined && s.tools === undefined && s.timeout === undefined && s.enabled), "managed: true takes only the server's name: the organization's server is set up on Integrations")
  .refine((s) => s.managed === true || (s.url === undefined) !== (s.command === undefined), "needs a url or a command, and not both")
  .refine((s) => s.url !== undefined || (s.transport === undefined && s.headers === undefined), "transport and headers are only for a server with a url")
  .refine((s) => s.command !== undefined || (s.args === undefined && s.env === undefined), "args and env are only for a server with a command");

function httpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !/\s/.test(value);
  } catch {
    return false;
  }
}

/**
 * An address on the agent's own machine or network: this machine, a private range, link-local
 * (which is where a cloud's metadata service is), the shared range of a carrier. An MCP server in a
 * template is a service on the internet; one at such an address would let a template reach what
 * only the agent's machine can, such as its firewall. The URL parser has already turned `2130706433`
 * and `0x7f.1` into `127.0.0.1`.
 */
export function privateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || [".localhost", ".local", ".internal", ".lan", ".home.arpa"].some((end) => host.endsWith(end)) || host === "home.arpa" || (!host.includes(".") && !host.includes(":"))) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) return privateV4(Number(v4[1]), Number(v4[2]), Number(v4[3]));
  if (!host.includes(":")) return false;
  const groups = v6Groups(host);
  // An address that cannot be read is not let through as a public one.
  if (!groups) return true;
  const [a, b, c, d, e, f, g, h] = groups as [number, number, number, number, number, number, number, number];
  const embedded = (hi: number, lo: number) => privateV4(hi >> 8, hi & 0xff, lo >> 8);
  if (groups.every((group) => group === 0)) return true;
  // Unique local, link-local, the old site-local, multicast.
  if ((a & 0xfe00) === 0xfc00 || (a & 0xffc0) === 0xfe80 || (a & 0xffc0) === 0xfec0 || (a & 0xff00) === 0xff00) return true;
  // An IPv4 address inside: `::1`, `::127.0.0.1`, `::ffff:10.0.0.1`.
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && (f === 0 || f === 0xffff)) return f === 0 && g === 0 ? true : embedded(g, h) || (f === 0 && g === 0);
  // NAT64 (64:ff9b::/96) and 6to4 (2002::/16) carry an IPv4 address: private if that one is.
  if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) return embedded(g, h);
  // The NAT64 prefix for local use (64:ff9b:1::/48): wherever in it the IPv4 address sits, it is a network's own.
  if (a === 0x64 && b === 0xff9b && c === 1) return true;
  if (a === 0x2002) return embedded(b, c);
  return false;
}
/** This machine, the private ranges, link-local, a carrier's shared range, the protocol and test ranges, multicast and beyond. */
function privateV4(a: number, b: number, c: number): boolean {
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}
/** An IPv6 address as its eight groups, with a dotted IPv4 tail read as two; null when it is not one. */
function v6Groups(host: string): number[] | null {
  let text = host;
  const tail = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (tail) text = `${tail[1]}${((Number(tail[2]) << 8) | Number(tail[3])).toString(16)}:${((Number(tail[4]) << 8) | Number(tail[5])).toString(16)}`;
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === "" ? [] : part.split(":").map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN)));
  const head = parse(halves[0] ?? "");
  const rest = halves.length === 2 ? parse(halves[1] ?? "") : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  const groups = [...head, ...Array<number>(Math.max(fill, 0)).fill(0), ...rest];
  return groups.length === 8 && groups.every((group) => !Number.isNaN(group)) && fill >= 0 ? groups : null;
}
function publicUrl(value: string): boolean {
  try {
    return !privateHost(new URL(value).hostname);
  } catch {
    return true;
  }
}
function noReference(value: string): boolean {
  return !value.includes("${");
}

/** Options whose value is a credential by their name alone: `-p`, `-k`, `-t`, `--password`, `--pw`, `--auth`, `--api-key`. */
const CREDENTIAL_WORDS = new Set(["pw", "auth", "authorization", "bearer", "cred", "creds", "login-token"]);
function credentialOption(option: string): boolean {
  const name = /^--?([A-Za-z][A-Za-z0-9_-]*)$/.exec(option)?.[1];
  if (!name || name.length < 2) return false;
  return namesSecret(name) || CREDENTIAL_WORDS.has(name.toLowerCase());
}
/** A header written out with a credential in it: `Authorization: Bearer abc`, `X-Api-Key: abc`. A place still to fill in is none. */
function credentialHeader(header: string): boolean {
  const match = /^\s*([A-Za-z0-9-]+)\s*:\s*(.*)$/.exec(header);
  if (!match) return false;
  const value = (match[2] ?? "").replace(/^(Bearer|Basic|Token)\s+/i, "").trim();
  return value !== "" && value !== MCP_PLACEHOLDER && !/^\$\{/.test(value) && (namesSecret(match[1] as string) || /^(cookie|proxy-authorization)$/i.test(match[1] as string));
}
/** A value that is plainly no credential: a number, a time, a path, an address, a word an option takes, or a place still to fill in. */
function harmlessValue(value: string): boolean {
  if (value === MCP_PLACEHOLDER) return true;
  if (/^[0-9]+(\.[0-9]+)?(ms|s|m|h|d|k|kb|mb|gb)?$/i.test(value)) return true;
  if (/^(true|false|yes|no|on|off|none|null|auto|default|basic|oauth|oauth2|digest|stdio|sse|http|https|json|text|yaml|debug|info|warn|error|read|write|read-only)$/i.test(value)) return true;
  if (/^(\.{0,2}|~)\//.test(value) || /^[a-z][a-z0-9+.-]*:\/\/[^@\s]+$/i.test(value)) return true;
  return false;
}

/** The parts of an `openclaw.mcp` step that still hold what a capture put there for a person to fill in. */
export function mcpPlaceholders(spec: { url?: string; args?: string[] }): string[] {
  return [...(spec.url?.includes(MCP_PLACEHOLDER) ? ["url"] : []), ...(spec.args?.some((arg) => arg.includes(MCP_PLACEHOLDER)) ? ["args"] : [])];
}

/** The secrets an `openclaw.mcp` step refers to as `${NAME}`, in its headers and its `env`. */
export function mcpReferences(spec: { headers?: Record<string, string>; env?: Record<string, string> }): string[] {
  // Also called with what was typed on a command line, before it is known to be a step. Any
  // `${…}` counts, also one that is no name, so that it is refused and not passed on as text.
  const list = (value: unknown): unknown[] => (isObject(value) ? Object.values(value) : []);
  const texts = [...list(spec.headers), ...list(spec.env)].filter((value): value is string => typeof value === "string");
  return [...new Set(texts.flatMap((value) => [...value.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1] as string)))];
}

const settingSpec = z.strictObject({
  /** A console tool, by its name in the catalog (`apps/saas/lib/tools/catalog.ts`). */
  tool: z.string().regex(/^[a-z][a-z0-9_]*$/, "must be the name of a ControlClaw tool, like egress_create_rule"),
  values: z.record(z.string(), json).default({}),
});

/** `644`, `0644` or `"644"`: YAML reads the first two as numbers. Kept as octal digits. */
const mode = z
  .union([z.string(), z.number().int().min(0)])
  .transform((m) => String(m).replace(/^0(?=[0-7]{3,4}$)/, ""))
  .refine((m) => /^[0-7]{3,4}$/.test(m), "must be a file mode like 644 or 0755");

const fileSpec = z.strictObject({
  path: target,
  from: inFolder,
  ifMissing: z.boolean().default(false),
  /** Replace `{{note}}` and `{{name}}` in the file's text with the agent's note and name. */
  fill: z.boolean().default(false),
  mode: mode.optional(),
});

const lineSpec = z
  .strictObject({
    file: target,
    match: z.string().min(1).refine(isRegExp, "must be a regular expression"),
    line: z.string().min(1).refine((l) => !/[\r\n]/.test(l), "must be one line"),
  })
  .refine((s) => !isRegExp(s.match) || new RegExp(s.match).test(s.line), { message: "must match its own `match`, or the step would never hold", path: ["line"] });

const runSpec = z.strictObject({
  apply: inFolder,
  verify: inFolder,
  /** Seconds each script may take. */
  timeout: z.number().int().min(1).max(3600).default(300),
});

function isRegExp(source: string): boolean {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
}

const SPECS = {
  "openclaw.plugin": pluginSpec,
  "openclaw.config": configSpec,
  "openclaw.skill": skillSpec,
  "openclaw.notes": notesSpec,
  "openclaw.schedule": scheduleSpec,
  "openclaw.mcp": mcpSpec,
  "controlclaw.setting": settingSpec,
  file: fileSpec,
  line: lineSpec,
  run: runSpec,
} satisfies Record<KindName, z.ZodType>;

export type Specs = { [K in KindName]: z.output<(typeof SPECS)[K]> };

type StepOf<K extends KindName> = {
  id: string;
  /** What the step does, for a person: shown in the console's checklist. */
  title: string | null;
  /** A step the template can do without (a download that may be blocked): its failure is recorded and the run goes on. */
  optional: boolean;
  kind: K;
  spec: Specs[K];
  /** What a person still has to provide (`secret:HUBSPOT_TOKEN`). Reported, never stored. */
  needs: string[];
  restart: "openclaw" | null;
};
export type Step = { [K in KindName]: StepOf<K> }[KindName];

export type TemplateFile = {
  name: string;
  description: string | null;
  uses: string[];
  /** What a person still has to do after the template is applied. The console shows it, with a link. */
  todo: Todo[];
  steps: Step[];
};

/**
 * Where in the console a to-do item is done. A fixed list: a template never carries a link or
 * markup of its own, only one of these names, and the console knows the page for each.
 */
export const TODO_DESTINATIONS = [
  "connect-channel",
  "connect-google",
  "turn-on-meetings",
  "meet-sign-in",
  "add-secret",
  "add-mailbox",
  "phone-number",
  "company-domain-rule",
  "email-rules",
  "files",
  "connect-app",
] as const;
export type TodoDestination = (typeof TODO_DESTINATIONS)[number];

/** One thing a person does after the template is applied. */
export type Todo = {
  id: string;
  title: string;
  /** One line on why this template needs it. */
  why: string;
  go: TodoDestination;
  /** With `go: add-secret`: the secret's name. */
  secret: string | null;
  optional: boolean;
};

export class TemplateError extends Error {
  constructor(public readonly problems: string[]) {
    super(problems.join("\n"));
  }
}

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const NEED = /^[a-z]+:[A-Za-z0-9_.-]+$/;
const STEP_FIELDS = new Set<string>(["id", "title", "optional", "needs", "restart", ...KINDS]);
/** One zod issue in plain words, with the field's name. */
function explain(issue: z.core.$ZodIssue, spec: unknown, kind: string): string[] {
  const field = issue.path.join(".");
  if (issue.code === "unrecognized_keys") return issue.keys.map((key) => `unknown field "${[...issue.path, key].join(".")}" in ${kind}`);
  let at: unknown = spec;
  for (const key of issue.path) at = isObject(at) || Array.isArray(at) ? (at as Record<PropertyKey, unknown>)[key] : undefined;
  if (!field) return [`${kind} ${issue.message}`];
  if (at === undefined) return [`"${field}" is missing in ${kind}`];
  const is = at === null || isObject(at) ? "" : `. It is ${shown(at)}`;
  if (issue.code === "invalid_type") return [`"${field}" must be ${issue.expected === "object" ? "a group of fields" : `a ${issue.expected}`}${is}`];
  if (issue.code === "invalid_union") return [`"${field}" has a value a template cannot hold${is}`];
  return [`"${field}" ${issue.message}${is}`];
}

/** The fields of a step that hold a secret written out. `${NAME}` is a reference, not a secret. */
function secretsOf(kind: KindName, spec: Specs[KindName]): string[] {
  const fields = secretFields;
  if (kind === "openclaw.plugin") return fields((spec as Specs["openclaw.plugin"]).config, ["config"]);
  if (kind === "controlclaw.setting") return fields((spec as Specs["controlclaw.setting"]).values, ["values"]);
  if (kind === "openclaw.config") {
    const { path, value } = spec as Specs["openclaw.config"];
    const named = namesSecret(path.split(".").pop() ?? "");
    return fields(value, [path], named);
  }
  if (kind === "line") return secretInText((spec as Specs["line"]).line) ? ["line"] : [];
  if (kind === "openclaw.schedule") return (spec as Specs["openclaw.schedule"]).message.split("\n").some((line) => secretInText(line)) ? ["message"] : [];
  if (kind === "openclaw.mcp") {
    const { url, headers, command, args, env } = spec as Specs["openclaw.mcp"];
    // What is left of a value once its `${NAME}` references are taken out is what the template itself holds.
    const own = (value: string) => value.replace(new RegExp(MCP_REFERENCE.source, "g"), "").trim();
    const held = (group: string, values: Record<string, string> | undefined) =>
      Object.entries(values ?? {}).flatMap(([key, value]) => (tokenShapeIn(own(value)) || ((namesSecret(key) || group === "headers") && looksSecret(own(value).replace(/^(Bearer|Basic|Token)\s+/i, ""))) ? [`${group}.${key}`] : []));
    // An address or a command line holds a key in ways no name announces: a part of the path
    // (`/s/<key>/mcp`), the value after a short option (`-p <password>`), an address given as an argument.
    const parts = (value: string) => value.split(/[/?#&=:,\s]+/).filter((part) => part && part !== MCP_PLACEHOLDER);
    const keyIn = (value: string) => parts(value).some(randomLooking);
    const pathOf = (value: string) => {
      try {
        const parsed = new URL(value);
        return `${parsed.pathname}${parsed.search}${parsed.hash}`;
      } catch {
        return value;
      }
    };
    const badArg = (arg: string, index: number, all: string[]) => {
      if (keyIn(arg)) return true;
      // The value of an option: `-p hunter2secretpw`. A bare word with nothing a package, a path or a version has.
      const afterOption = /^--?[A-Za-z]/.test(all[index - 1] ?? "") && !(all[index - 1] ?? "").includes("=");
      if (afterOption && !arg.startsWith("-") && /^[A-Za-z0-9+=]+$/.test(arg) && looksSecret(arg)) return true;
      // A hint, not a guarantee: a command line can hold a credential in more ways than a rule can name.
      // What follows an option that names a credential is one, however plain: `--password tiger`, `--token abc`,
      // `--pw x`, `--auth abc`. After a short option that only may take one (`-p`, `-P`, `-k`, `-t`) a value is
      // refused when it does not read as a plain word or a number: `-p hunter2`, not `-p prod` or `-p 8080`.
      // Also a user with a password (`-u anna:tiger`, `--user anna:tiger`) and a header that carries a
      // credential (`-H 'Authorization: Bearer abc'`). A template cannot hold these; the program has to
      // take them from its environment (`env: { NAME: "${NAME}" }`).
      const before = all[index - 1] ?? "";
      const plainWord = (value: string) => /^[a-z][a-z-]*$/.test(value);
      if (!arg.startsWith("-") && !before.includes("=")) {
        if (credentialOption(before) && !harmlessValue(arg)) return true;
        if (/^-[pPkt]$/.test(before) && !harmlessValue(arg) && (!plainWord(arg) || namesSecret(arg))) return true;
        if (/^(-u|--user|--login)$/.test(before) && /^[^\s:/]+:[^\s:/]+$/.test(arg)) return true;
      }
      if (/^(-H|--header)$/.test(before) && credentialHeader(arg)) return true;
      // The same written as one argument: `--password=x`, `-p=x`, `--user=anna:tiger`, `--header=…`, and
      // `-pSECRET` with the value attached. `-p8080` is a number, and `-print` and `-path` are options of
      // their own; `-psecret` is not.
      const assigned = /^(--?[A-Za-z][A-Za-z0-9_-]*)=(.+)$/.exec(arg);
      if (assigned) {
        const [, option = "", value = ""] = assigned;
        if (credentialOption(option) && !harmlessValue(value)) return true;
        if (/^-[pPkt]$/.test(option) && !harmlessValue(value) && (!plainWord(value) || namesSecret(value))) return true;
        if (/^(-u|--user|--login)$/.test(option) && /^[^\s:/]+:[^\s:/]+$/.test(value)) return true;
        if (/^(-H|--header)$/.test(option) && credentialHeader(value)) return true;
      }
      const attachedTo = /^-([pPkt])(.+)$/.exec(arg);
      if (attachedTo && !assigned && !harmlessValue(attachedTo[2] as string) && (!plainWord(attachedTo[2] as string) || namesSecret(attachedTo[2] as string))) return true;
      // A value attached to a short option: `-phunter2secretpw`. Letters alone after one dash are options run together (`-xzvf`).
      const attached = /^-[A-Za-z]([^-=].*)$/.exec(arg)?.[1] ?? /^--?[A-Za-z][A-Za-z0-9_-]*=(.+)$/.exec(arg)?.[1];
      return !!attached && attached !== MCP_PLACEHOLDER && attached.length >= 8 && /[A-Za-z]/.test(attached) && /[0-9]/.test(attached) && /^[A-Za-z0-9+=_.-]+$/.test(attached) && !/^[a-z]+(-[a-z]+)*-?[0-9]{1,2}$/.test(attached);
    };
    return [
      ...(url && (secretInText(url) || keyIn(pathOf(url))) ? ["url"] : []),
      ...held("headers", headers),
      ...held("env", env),
      // What a capture left to fill in is no value.
      ...(command && (secretInText([command, ...(args ?? [])].join(" ").replaceAll(MCP_PLACEHOLDER, "")) || (args ?? []).some(badArg)) ? ["args"] : []),
    ];
  }
  return [];
}

function parseStep(raw: unknown, index: number, problems: string[]): Step | null {
  if (!isObject(raw)) {
    problems.push(`step ${index + 1}: must be a group of fields with an id and one kind`);
    return null;
  }
  const id = raw.id;
  if (typeof id !== "string" || !NAME.test(id)) {
    problems.push(`step ${index + 1}: "id" ${id === undefined ? "is missing" : "must be lowercase letters, digits and dashes"}`);
    return null;
  }
  const at = `step "${id}"`;
  const before = problems.length;
  for (const key of Object.keys(raw)) if (!STEP_FIELDS.has(key)) problems.push(`${at}: unknown field "${key}"`);
  const kinds = KINDS.filter((kind) => kind in raw);
  if (kinds.length !== 1) {
    problems.push(`${at}: ${kinds.length ? `has ${kinds.length} kinds (${kinds.join(", ")}); a step has one` : `has no kind; use one of ${KINDS.join(", ")}`}`);
    return null;
  }
  const kind = kinds[0] as KindName;

  let needs: string[] = [];
  if (raw.needs !== undefined) {
    if (Array.isArray(raw.needs) && raw.needs.every((n): n is string => typeof n === "string" && NEED.test(n))) needs = raw.needs;
    else problems.push(`${at}: "needs" must be a list of names like secret:HUBSPOT_TOKEN`);
  }
  if (raw.title !== undefined && (typeof raw.title !== "string" || !raw.title.trim() || raw.title.length > 80 || /[\r\n]/.test(raw.title))) problems.push(`${at}: "title" must be one line of at most 80 characters`);
  if (raw.optional !== undefined && typeof raw.optional !== "boolean") problems.push(`${at}: "optional" must be true or false`);
  if (raw.restart !== undefined && raw.restart !== "openclaw") problems.push(`${at}: "restart" can only be openclaw, not ${shown(raw.restart)}`);

  const parsed = SPECS[kind].safeParse(raw[kind]);
  if (!parsed.success) {
    if (!isObject(raw[kind])) problems.push(`${at}: "${kind}" must be a group of fields`);
    else for (const issue of parsed.error.issues) for (const line of explain(issue, raw[kind], kind)) problems.push(`${at}: ${line}`);
    return null;
  }
  for (const field of secretsOf(kind, parsed.data)) problems.push(`${at}: "${field}" looks like a secret. A template holds no secrets: name it in "needs", or refer to it as \${NAME}`);
  // A secret the server is given by reference is named, so the to-do list says which one to add.
  if (kind === "openclaw.mcp")
    for (const name of mcpReferences(parsed.data as Specs["openclaw.mcp"])) {
      const problem = secretNameProblem(name);
      if (problem) problems.push(`${at}: \${${name}} ${problem}. A header or an env value can refer only to a secret you add under Secrets`);
      else if (!needs.includes(`secret:${name}`)) problems.push(`${at}: refers to \${${name}}, so "needs" must name it: needs: [secret:${name}]`);
    }
  if (problems.length > before) return null;
  // One object for every kind: the kind and its spec were parsed together just above.
  return { id, title: typeof raw.title === "string" ? raw.title.trim() : null, optional: raw.optional === true, kind, spec: parsed.data, needs, restart: raw.restart === "openclaw" ? "openclaw" : null } as Step;
}

/** Plain text for a person: one line, no markup, no link. */
function plainLine(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\r\n<>]/.test(value) && !/https?:\/\/|www\./i.test(value);
}

function parseTodo(raw: unknown, problems: string[]): Todo[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push(`"todo" must be a list`);
    return [];
  }
  const items: Todo[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    const at = isObject(entry) && typeof entry.id === "string" && NAME.test(entry.id) ? `todo "${entry.id}"` : `todo ${index + 1}`;
    if (!isObject(entry)) {
      problems.push(`${at}: must be a group of fields with id, title, why and go`);
      continue;
    }
    const before = problems.length;
    for (const key of Object.keys(entry)) if (!["id", "title", "why", "go", "secret", "optional"].includes(key)) problems.push(`${at}: unknown field "${key}"`);
    if (typeof entry.id !== "string" || !NAME.test(entry.id)) problems.push(`${at}: "id" ${entry.id === undefined ? "is missing" : "must be lowercase letters, digits and dashes"}`);
    else if (seen.has(entry.id)) problems.push(`${at}: this id is used twice`);
    if (!plainLine(entry.title, 80)) problems.push(`${at}: "title" must be one line of plain text, at most 80 characters, with no link`);
    if (!plainLine(entry.why, 160)) problems.push(`${at}: "why" must be one line of plain text, at most 160 characters, with no link`);
    if (typeof entry.go !== "string" || !(TODO_DESTINATIONS as readonly string[]).includes(entry.go)) problems.push(`${at}: "go" must be one of ${TODO_DESTINATIONS.join(", ")}`);
    const secret = entry.secret;
    if (entry.go === "add-secret" ? typeof secret !== "string" || !/^[A-Z][A-Z0-9_]{1,63}$/.test(secret) : secret !== undefined)
      problems.push(`${at}: "secret" ${entry.go === "add-secret" ? "must be the secret's name, like GITHUB_TOKEN" : "is only for go: add-secret"}`);
    if (entry.optional !== undefined && typeof entry.optional !== "boolean") problems.push(`${at}: "optional" must be true or false`);
    if (problems.length > before) continue;
    seen.add(entry.id as string);
    items.push({ id: entry.id as string, title: (entry.title as string).trim(), why: (entry.why as string).trim(), go: entry.go as TodoDestination, secret: typeof secret === "string" ? secret : null, optional: entry.optional === true });
  }
  return items;
}

/** Minutes a time zone is ahead of UTC in January and in July; null for a zone this runtime does not know. */
function zoneOffsets(zone: string): [number, number] | null {
  try {
    const at = (month: number) => {
      const date = new Date(Date.UTC(2026, month, 15, 12));
      const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", hour: "numeric", minute: "numeric", day: "numeric" }).formatToParts(date);
      const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
      return (get("day") - 15) * 1440 + get("hour") * 60 + get("minute") - 720;
    };
    return [at(0), at(6)];
  } catch {
    return null;
  }
}

type SpacedJob = { id: string; cron?: string; zone: string };
/**
 * The first two jobs of a template that run less than five minutes from each other, time after
 * time; null when none do. What is compared:
 *
 * - two cron jobs, by their times of day, when they can fall on the same day: both name only days
 *   of the week and share one, both name only days of the month and share one, or either names
 *   neither. Their months must overlap. A job at 23:58 and one at 00:01 are compared with the
 *   first one's days moved on by one;
 * - in different time zones, with each zone's offset in January and in July.
 *
 * Not compared: a job in the agent's own zone with one in a named zone (the agent's zone is not
 * known here), and interval jobs, with a cron job or with each other: an interval has no time of
 * day. For those only the rate of all the jobs together is held to the limit.
 */
function jobsTooClose(jobs: SpacedJob[]): [string, string] | null {
  const floor = SCHEDULE_EVERY_MIN_MS / 60_000;
  /** `wraps`: the two runs are either side of midnight, and which comes first; `unknown` in different zones. */
  const sharesDay = (a: string, b: string, wraps: "no" | "a-then-b" | "b-then-a" | "unknown") => {
    const x = cronDays(a), y = cronDays(b);
    const overlap = (p: number[] | null, q: number[] | null) => !p || !q || p.some((value) => q.includes(value));
    if (!overlap(x.months, y.months)) return false;
    const onlyWeek = (d: typeof x) => d.daysOfWeek && !d.daysOfMonth;
    const onlyMonth = (d: typeof x) => d.daysOfMonth && !d.daysOfWeek;
    // Either side of midnight the later run is on the next day: the first job's days are moved on by
    // one (Monday 23:58 meets Tuesday 00:01, not Thursday's; the last day of a month meets the 1st).
    const next = { week: (days: number[]) => days.map((day) => (day + 1) % 7), month: (days: number[]) => [...new Set(days.flatMap((day) => (day >= 28 ? [day + 1, 1] : [day + 1])))] };
    const first = wraps === "a-then-b" ? x : wraps === "b-then-a" ? y : null;
    const moved = (d: typeof x, which: "week" | "month") => (d === first ? next[which]((which === "week" ? d.daysOfWeek : d.daysOfMonth) as number[]) : which === "week" ? d.daysOfWeek : d.daysOfMonth);
    if (wraps === "unknown") return true;
    if (onlyWeek(x) && onlyWeek(y)) return overlap(moved(x, "week"), moved(y, "week"));
    if (onlyMonth(x) && onlyMonth(y)) return overlap(moved(x, "month"), moved(y, "month"));
    return true;
  };
  for (let i = 0; i < jobs.length; i++) {
    for (let j = i + 1; j < jobs.length; j++) {
      const a = jobs[i]!, b = jobs[j]!;
      if (!a.cron || !b.cron) continue;
      // The agent's own zone (no zone named) against a named one cannot be compared.
      if ((a.zone === "") !== (b.zone === "")) continue;
      const shifts = a.zone === b.zone ? [0] : (() => {
        const za = zoneOffsets(a.zone), zb = zoneOffsets(b.zone);
        return za && zb ? [...new Set([za[0] - zb[0], za[1] - zb[1]])] : [];
      })();
      const ta = cronMinutesOfDay(a.cron), tb = cronMinutesOfDay(b.cron);
      for (const shift of shifts) {
        // `shift`: how far a's clock is ahead of b's. The same moment is `at` on a's clock and `at - shift` on b's.
        const close = ta.some((at) => tb.some((other) => {
          const gap = (((other + shift - at) % 1440) + 1440) % 1440;
          const apart = Math.min(gap, 1440 - gap);
          if (apart >= floor) return false;
          const wraps = shift !== 0 ? "unknown" : Math.abs(other - at) < floor ? "no" : at > other ? "a-then-b" : "b-then-a";
          return sharesDay(a.cron as string, b.cron as string, wraps);
        }));
        if (close) return [a.id, b.id];
      }
    }
  }
  return null;
}

/** Validates one parsed YAML document. Throws a `TemplateError` listing every problem. */
export function parseTemplate(raw: unknown): TemplateFile {
  const problems: string[] = [];
  if (!isObject(raw)) throw new TemplateError(["the template must be a group of fields: name, steps"]);
  for (const key of Object.keys(raw)) if (!["name", "description", "uses", "todo", "steps"].includes(key)) problems.push(`unknown field "${key}"`);
  if (typeof raw.name !== "string" || !NAME.test(raw.name)) problems.push(`"name" ${raw.name === undefined ? "is missing" : "must be lowercase letters, digits and dashes"}`);
  if (raw.description !== undefined && typeof raw.description !== "string") problems.push(`"description" must be text`);
  let uses: string[] = [];
  if (raw.uses !== undefined) {
    if (Array.isArray(raw.uses) && raw.uses.every((u): u is string => typeof u === "string" && inFolder.safeParse(u).success)) uses = raw.uses;
    else problems.push(`"uses" must be a list of bundle folders, like bundles/web-search`);
  }
  const todo = parseTodo(raw.todo, problems);
  const steps: Step[] = [];
  if (raw.steps !== undefined && !Array.isArray(raw.steps)) problems.push(`"steps" must be a list`);
  const seen = new Set<string>();
  for (const [index, entry] of (Array.isArray(raw.steps) ? raw.steps : []).entries()) {
    const step = parseStep(entry, index, problems);
    if (!step) continue;
    if (seen.has(step.id)) problems.push(`step "${step.id}": this id is used twice`);
    seen.add(step.id);
    steps.push(step);
  }
  if (!uses.length && !Array.isArray(raw.steps)) problems.push(`"steps" is missing`);
  problems.push(...setProblems(steps));
  if (problems.length) throw new TemplateError(problems);
  return { name: raw.name as string, description: (raw.description as string | undefined) ?? null, uses, todo, steps };
}

/**
 * The rules that hold for all the steps that are applied together: one file's, or a template's with
 * the steps of the bundles it uses. One job and one MCP server under a name, a few jobs, and jobs
 * that do not pile up.
 */
export function setProblems(steps: Step[]): string[] {
  return setProblemsOf(steps.map(setItemOf));
}

/** What the set rules look at in a step: the job it schedules or the MCP server it adds. */
export type SetItem = { id: string; job?: { name: string; cron?: string | null; every?: string | null; timeZone?: string | null; enabled: boolean }; server?: string };
export const setItemOf = (step: Step): SetItem => ({
  id: step.id,
  ...(step.kind === "openclaw.schedule" ? { job: { name: step.spec.name, cron: step.spec.cron, every: step.spec.every, timeZone: step.spec.timeZone, enabled: step.spec.enabled } } : {}),
  ...(step.kind === "openclaw.mcp" ? { server: step.spec.name } : {}),
});

/** The set rules, on what they look at. The console has this much of a template it keeps with an agent. */
export function setProblemsOf(steps: SetItem[]): string[] {
  const problems: string[] = [];
  const named = new Map<string, string>();
  for (const step of steps) {
    // One job under a name, however it is written: "Daily report" and "daily-report" are one job to OpenClaw's scheduler.
    const identity = step.job ? scheduleKey(step.job.name) : step.server ? `mcp:${step.server}` : null;
    if (identity && named.has(identity)) problems.push(`step "${step.id}": ${step.job ? "another step schedules a job of this name" : "another step adds an MCP server of this name"} (step "${named.get(identity)}")`);
    else if (identity) named.set(identity, step.id);
  }
  // Every job is a turn of the agent, with its tools and its cost: a template has a few, and all of
  // them together run no more often than one job may.
  const scheduled = steps.filter((step): step is SetItem & { job: NonNullable<SetItem["job"]> } => !!step.job);
  // A job that is added paused runs nothing until a person switches it on; it still counts as one of the ten.
  const jobs = scheduled.filter((step) => step.job.enabled);
  if (scheduled.length > TEMPLATE_SCHEDULES_MAX) problems.push(`the template schedules ${scheduled.length} jobs, and a template may schedule ${TEMPLATE_SCHEDULES_MAX}`);
  const perMinute = jobs.reduce((sum, step) => sum + 1 / (step.job.cron ? (cronMinGapMinutes(step.job.cron) ?? 5) : (everyMs(step.job.every ?? "") ?? SCHEDULE_EVERY_MIN_MS) / 60_000), 0);
  if (jobs.length > 1 && perMinute > 60_000 / SCHEDULE_EVERY_MIN_MS + 1e-9) problems.push(`the template's ${jobs.length} jobs together run more often than once every 5 minutes. Space them out, or schedule fewer`);
  // Jobs that are each rare can still pile up: ten at 08:00, or two a minute apart every day.
  const close = jobsTooClose(jobs.map((step) => ({ id: step.id, cron: step.job.cron ?? undefined, zone: step.job.timeZone ?? "" })));
  if (close && !(jobs.length > 1 && perMinute > 60_000 / SCHEDULE_EVERY_MIN_MS + 1e-9)) problems.push(`step "${close[1]}": its job runs less than 5 minutes from the job of step "${close[0]}". Move one of them`);
  return problems;
}

/**
 * A bundle applied beside what an agent already has: its template, and other bundles. The set rules
 * hold for all of it together, since all of it is on one agent. Only what the bundle adds to the
 * trouble is said: what the agent has is not this bundle's to answer for. The other steps are named
 * with where they come from (`morning-brief (the agent's template)`).
 */
export function besideProblems(bundle: SetItem[], has: Array<{ from: string; steps: SetItem[] }>): string[] {
  const others = has.flatMap((set) => set.steps.map((step) => ({ ...step, id: `${step.id} (${set.from})` })));
  const before = new Set(setProblemsOf(others));
  const problems = setProblemsOf([...others, ...bundle]).filter((problem) => !before.has(problem));
  // The spacing rule names only the first pair it finds, which may be two jobs the agent already
  // has: each of the bundle's jobs is also put next to each job that is there, one pair at a time.
  const TOO_CLOSE = "its job runs less than 5 minutes from the job of step";
  if (!problems.some((problem) => problem.includes(TOO_CLOSE)))
    pairs: for (const mine of bundle.filter((step) => step.job?.enabled))
      for (const other of others.filter((step) => step.job?.enabled)) {
        const close = setProblemsOf([other, mine]).find((problem) => problem.includes(TOO_CLOSE));
        if (close) {
          problems.push(close);
          break pairs;
        }
      }
  return problems;
}

/** What a directory skill's `controlclaw.yaml` holds: its setup. Only settings steps, and to-dos. */
export type SkillSetup = {
  title: string | null;
  category: string | null;
  todo: Todo[];
  steps: Array<StepOf<"controlclaw.setting">>;
};

/**
 * Validates a skill's `controlclaw.yaml` (docs/plans/skills-directory.md). It holds a title, a
 * category, to-dos and `controlclaw.setting` steps, and no other kind of step: a skill that needs a
 * script, a plugin or a config value is a template that carries the skill.
 */
export function parseSkillSetup(raw: unknown): SkillSetup {
  const problems: string[] = [];
  if (!isObject(raw)) throw new TemplateError(["it must be a group of fields: title, category, todo, steps"]);
  for (const key of Object.keys(raw)) if (!["title", "category", "todo", "steps"].includes(key)) problems.push(`unknown field "${key}"`);
  if (raw.title !== undefined && !plainLine(raw.title, 60)) problems.push(`"title" must be one line of plain text, at most 60 characters, with no link`);
  if (raw.category !== undefined && !plainLine(raw.category, 30)) problems.push(`"category" must be one line of plain text, at most 30 characters, with no link`);
  const todo = parseTodo(raw.todo, problems);
  const steps: SkillSetup["steps"] = [];
  if (raw.steps !== undefined && !Array.isArray(raw.steps)) problems.push(`"steps" must be a list`);
  const seen = new Set<string>();
  for (const [index, entry] of (Array.isArray(raw.steps) ? raw.steps : []).entries()) {
    const other = isObject(entry) ? KINDS.filter((kind) => kind !== "controlclaw.setting" && kind in entry) : [];
    if (other.length) {
      problems.push(`step ${isObject(entry) && typeof entry.id === "string" ? `"${entry.id}"` : index + 1}: a skill's setup has only controlclaw.setting steps, not ${other.join(", ")}. A template can carry the skill and do the rest`);
      continue;
    }
    const step = parseStep(entry, index, problems);
    if (!step || step.kind !== "controlclaw.setting") continue;
    if (seen.has(step.id)) problems.push(`step "${step.id}": this id is used twice`);
    seen.add(step.id);
    steps.push(step);
  }
  if (problems.length) throw new TemplateError(problems);
  return { title: typeof raw.title === "string" ? raw.title.trim() : null, category: typeof raw.category === "string" ? raw.category.trim() : null, todo, steps };
}
