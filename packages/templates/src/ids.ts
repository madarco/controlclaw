/**
 * The few things about an organization's own templates that the console's pages, its server and
 * the agent all have to agree on. This file imports nothing, so a page can use it.
 */

/**
 * A template an organization keeps in the console. Its id is the console's (`org-…`) and never the
 * name of a folder in the release, so the two kinds cannot be taken for each other. One definition,
 * for the console and for the agent.
 */
export const ORG_TEMPLATE_ID = /^org-[a-z0-9]{8,40}$/;
export function isOrgTemplateId(id: string | null | undefined): id is string {
  return !!id && ORG_TEMPLATE_ID.test(id);
}

/**
 * Characters a person cannot see or that change how text reads: control characters other than tab,
 * newline and carriage return, soft hyphen, zero-width and direction marks, the line and paragraph
 * separators, and tag characters. Refused in a template's files and in its name: a script must be
 * what it looks like, and two names must not look the same and be different.
 */
export const HIDDEN_CHARACTERS = /[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/u;

/** How large a template an organization keeps may be. */
export const BUNDLE_LIMITS = { files: 40, fileBytes: 64 * 1024, totalBytes: 256 * 1024 } as const;

/** A step's file as the template has it: `./scripts//a.sh` is `scripts/a.sh`. */
export const bundlePath = (relative: string) => relative.replace(/^(\.\/)+/, "").replace(/\/+/g, "/");

/** `timeZone` is an IANA name (`Europe/Lisbon`); `UTC` when the console did not learn one. */
export type AgentVars = { note: string; name: string; timeZone: string };

/** One line, no control characters, 200 characters at most. */
export function cleanVar(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, 200) : "";
}

/**
 * `{{note}}`, `{{name}}` and `{{timeZone}}` in a file's text. `{{note|the person who set you up}}`
 * gives the words to use when the value is empty. Anything else in braces is left as it is.
 */
export function fillVars(text: string, vars: AgentVars): string {
  return text.replace(/\{\{\s*(note|name|timeZone)\s*(?:\|([^}]*))?\}\}/g, (_m, key: keyof AgentVars, fallback?: string) => vars[key] || (fallback ?? "").trim());
}

// Save as template: the lists the agent reads by and the console checks by. One definition for both.

/** The instruction files a capture takes. The console accepts no other file outside `skills/`. */
export const CAPTURE_FILES = ["SOUL.md", "AGENTS.md", "HEARTBEAT.md"] as const;
/** In the workspace and never read: the agent's memory, its person, its identity, its notes on local tools. */
export const CAPTURE_PRIVATE = ["USER.md", "MEMORY.md", "IDENTITY.md", "TOOLS.md", "memory"] as const;
/**
 * What a capture session's template may never hold or write, by a part of the path: the files
 * above, and where OpenClaw keeps conversations and logins (`sessions`, `credentials`,
 * `auth-profiles.json`, an `.env`). Whatever the capitals. Checked on the agent, on the firewall and
 * in the console: the agent's check runs on the box the model had root on.
 */
const SESSION_PRIVATE = new Set([...CAPTURE_PRIVATE, "sessions", "credentials", "auth-profiles.json", ".env"].map((name) => name.toLowerCase()));
export const capturePrivatePath = (path: string) => path.split(/[\\/]+/).some((part) => SESSION_PRIVATE.has(part.toLowerCase()) || part.toLowerCase().endsWith(".env"));
/**
 * The OpenClaw settings a capture reports when they are set. Only ones that cannot widen what an
 * agent may do or reach: how it thinks and answers, a time limit, and tools it is denied. The
 * console keeps the same list and checks every value.
 */
export const CAPTURE_CONFIG_PATHS = ["agents.defaults.thinkingDefault", "agents.defaults.reasoningDefault", "agents.defaults.fastModeDefault", "agents.defaults.verboseDefault", "agents.defaults.timeoutSeconds", "tools.deny", "messages.responsePrefix", "messages.visibleReplies"] as const;
/** Plugins ControlClaw installs on every agent. Having them says nothing about this agent. */
export const CONTROLCLAW_PLUGINS = ["agentmail", "brave", "duckduckgo", "google-meet", "parallel", "tavily", "cc-meeting-guard", "cc-meeting-voice"] as const;
/** How many files of one skill a capture takes. */
export const CAPTURE_SKILL_FILES = 12;

// Scheduled jobs and MCP servers (docs/plans/template-schedule-mcp-steps.md): what the runner, the
// capture and the console agree on.

/**
 * A job's name: one line a person reads, as OpenClaw shows it. Jobs an agent made for itself are
 * named in words ("Weekly report"), so a capture has to be able to keep the name as it is.
 */
export const SCHEDULE_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.,:()'&+/-]{0,59}$/;
/** An MCP server's name: a key in OpenClaw's config, and the start of its tools' names. */
export const MCP_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const jobSlug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
/** Jobs OpenClaw makes by itself. A template cannot name one, and a capture never reads one. */
const OPENCLAW_JOBS = ["heartbeat-main", "skill-collection-review-main", "memory-dreaming-promotion"];
export const isOpenclawJob = (name: string) => OPENCLAW_JOBS.includes(jobSlug(name));
/** The start of the identity OpenClaw keeps a template's job under. Any other key is someone else's job. */
export const SCHEDULE_KEY_PREFIX = "controlclaw:schedule:";
/** That identity: adding a job with a key that exists changes that job and makes no second. */
export const scheduleKey = (name: string) => `${SCHEDULE_KEY_PREFIX}${jobSlug(name)}`;
/**
 * The agent's main conversation: where its person writes to it, on whichever channel. A job tied to
 * it sends its answer there. Without it OpenClaw refuses to deliver the answer of a job that runs
 * on its own ("implicit isolated cron delivery"), since "the last channel used" could be any room.
 */
export const MAIN_SESSION = "agent:main:main";
/** How many jobs and how many servers a capture takes, and how long a job's message may be. */
export const CAPTURE_SCHEDULES = 20;
export const CAPTURE_MCP_SERVERS = 20;
export const SCHEDULE_MESSAGE_MAX = 2000;
export const SCHEDULE_EVERY_MIN_MS = 5 * 60_000;
/** `${NAME}` in an MCP server's header, argument or `env` value: a secret kept elsewhere. */
export const MCP_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]{0,63})\}/;
/**
 * What stands in a captured MCP server for a part that was not read: the rest of an address, the
 * value of an argument. A person writes the real thing in its place; a template that still has one
 * cannot be saved or applied.
 */
export const MCP_PLACEHOLDER = "FILL_IN";
/**
 * An argument that is an option's name and nothing more: one letter after one dash (`-y`, `-p`), or
 * a word after two (`--region`, `--api-key`). Anything longer after one dash is not a name: `-pSECRET`
 * is the option with its value attached. A long option's name is words of letters with at most two
 * digits in all (`--http2`), so a value passed off as a name is not one either.
 */
export const MCP_FLAG = /^(-[A-Za-z]|--[A-Za-z][A-Za-z]*(?:[0-9]{0,2})(?:-[A-Za-z]+[0-9]{0,2}){0,6})$/;
/** An argument as a capture keeps it: an option's name, with `FILL_IN` for a value it had; anything else is `FILL_IN`. */
export function mcpArgName(arg: string): string {
  const at = arg.indexOf("=");
  const flag = at < 0 ? arg : arg.slice(0, at);
  if (flag.length > 40 || !MCP_FLAG.test(flag) || (flag.match(/[0-9]/g)?.length ?? 0) > 2) return MCP_PLACEHOLDER;
  return at < 0 ? flag : `${flag}=${MCP_PLACEHOLDER}`;
}
/** A command's name as a capture keeps it: the first word of what is configured, without the folder it is in. */
export const mcpCommandName = (command: string) => (command.trim().split(/\s+/)[0] ?? "").split("/").pop() ?? "";

/**
 * Whether `${NAME}` may be in a template: the name of a secret an organization keeps on its
 * firewall, and never a variable OpenClaw's environment has anyway. A template that could name
 * `${OPENCLAW_GATEWAY_TOKEN}` in a header would send the agent's own keys to any address.
 */
/**
 * The names a secret cannot have, because the agent's environment has them for itself. One
 * definition: the agent refuses to be handed a secret under such a name (`vm-agent/src/secrets.ts`),
 * and a template cannot refer to one.
 */
export const RESERVED_SECRET_NAME = /^(?:PATH|HOME|SHELL|USER|LOGNAME|ENV|BASH_ENV|IFS|NODE_.*|LD_.*|OPENCLAW_.*|CONTROLCLAW_.*|AGENTMAIL_.*)$/;
/** More that a template must not name, which the agent's or OpenClaw's environment may hold. */
const OWN_VARIABLES = /^(CC|CLAWHUB|NPM|XDG|LC|SSH|SYSTEMD|DBUS|DYLD|BASH|AI_GATEWAY|VERCEL|PLAYWRIGHT|CHROME|PULSE)_/;
const BUILT_IN_VARIABLES = ["PWD", "OLDPWD", "LANG", "LANGUAGE", "TERM", "TMPDIR", "TMP", "TEMP", "HOSTNAME", "MAIL", "DISPLAY", "EDITOR", "UID", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "INVOCATION_ID", "JOURNAL_STREAM", "NOTIFY_SOCKET", "SSL_CERT_FILE", "SSL_CERT_DIR", "KEYS_DIR", "TZ"];
export function secretNameProblem(name: string): string | null {
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(name)) return "is not a secret's name (capital letters, digits and _)";
  if (RESERVED_SECRET_NAME.test(name) || OWN_VARIABLES.test(name) || BUILT_IN_VARIABLES.includes(name)) return "is a variable the agent has by itself, not a secret of yours";
  return null;
}

/** How many jobs a template may schedule, and how often all of them together may run. */
export const TEMPLATE_SCHEDULES_MAX = 10;
/** Roots of OpenClaw's config that a step kind of their own governs: `openclaw.config` cannot write there. */
export const CONFIG_ROOTS_WITH_A_KIND: Record<string, string> = { mcp: "openclaw.mcp", cron: "openclaw.schedule", schedule: "openclaw.schedule", schedules: "openclaw.schedule", automations: "openclaw.schedule", plugins: "openclaw.plugin", skills: "openclaw.skill" };
/** The kind that governs a config path, by the path's first part whatever its capitals (`MCP.servers.x`); null for any other path. */
export function configRootKind(path: string): string | null {
  const root = (path.split(".")[0] ?? "").toLowerCase();
  return Object.hasOwn(CONFIG_ROOTS_WITH_A_KIND, root) ? (CONFIG_ROOTS_WITH_A_KIND[root] as string) : null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
/** One cron field as the numbers it allows; null when it cannot be read. `names` are the words a field takes for its numbers, from `low`. */
function cronSet(field: string, low: number, high: number, names: string[] = []): number[] | null {
  const number = (text: string) => (/^\d+$/.test(text) ? Number(text) : names.includes(text.toLowerCase()) ? names.indexOf(text.toLowerCase()) + low : NaN);
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const match = /^(\*|\?|([A-Za-z0-9]+)(?:-([A-Za-z0-9]+))?)(?:\/(\d+))?$/.exec(part);
    if (!match) return null;
    const from = match[2] === undefined ? low : number(match[2]);
    const to = match[2] === undefined ? high : match[3] === undefined ? (match[4] ? high : from) : number(match[3]);
    const step = match[4] === undefined ? 1 : Number(match[4]);
    if (Number.isNaN(from) || Number.isNaN(to) || from < low || to > high || from > to || step < 1) return null;
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return [...values].sort((x, y) => x - y);
}

/** The minutes and the hours a five-field cron expression runs at; null when they cannot be read. */
function cronMinutesAndHours(expression: string): { minutes: number[]; hours: number[] } | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  // Names of months and days are fine in the last two fields; only the first two decide the times of day.
  const minutes = cronSet(fields[0] as string, 0, 59);
  const hours = cronSet(fields[1] as string, 0, 23);
  return minutes && hours && minutes.length && hours.length ? { minutes, hours } : null;
}

/**
 * The days a cron expression runs on: the days of the month, the months and the days of the week
 * (0 is Sunday), each null when the field is `*` or cannot be read, which here means "any".
 */
export function cronDays(expression: string): { daysOfMonth: number[] | null; months: number[] | null; daysOfWeek: number[] | null } {
  const fields = expression.trim().split(/\s+/);
  const any = (field: string | undefined) => field === undefined || field === "*" || field === "?";
  return {
    daysOfMonth: any(fields[2]) ? null : cronSet(fields[2] as string, 1, 31),
    months: any(fields[3]) ? null : cronSet(fields[3] as string, 1, 12, MONTHS),
    // 7 is Sunday too.
    daysOfWeek: any(fields[4]) ? null : (cronSet((fields[4] as string).replace(/\b7\b/g, "0"), 0, 6, DAYS) ?? null),
  };
}

/** The shortest time between two runs of a five-field cron expression, in minutes; null when it cannot be read. */
export function cronMinGapMinutes(expression: string): number | null {
  const read = cronMinutesAndHours(expression);
  if (!read) return null;
  const { minutes, hours } = read;
  let gap = Infinity;
  for (let i = 1; i < minutes.length; i++) gap = Math.min(gap, (minutes[i] as number) - (minutes[i - 1] as number));
  // From the last minute of one hour to the first of the next, when it runs in two hours in a row
  // (23 and 0 count: nothing says the days are not in a row).
  const inARow = hours.some((hour) => hours.includes((hour + 1) % 24));
  if (inARow) gap = Math.min(gap, 60 - (minutes[minutes.length - 1] as number) + (minutes[0] as number));
  return gap === Infinity ? 60 : gap;
}

/** Every time of day a cron expression runs at, as minutes after midnight; empty when it cannot be read. */
export function cronMinutesOfDay(expression: string): number[] {
  const read = cronMinutesAndHours(expression);
  return read ? read.hours.flatMap((hour) => read.minutes.map((minute) => hour * 60 + minute)) : [];
}

/** ControlClaw's own MCP servers on an agent. Not a template's, and never captured. */
export const CONTROLCLAW_MCP_PREFIX = "controlclaw-";

/** `30m`, `2h`, `1d` in milliseconds; null for anything else. */
export function everyMs(text: string): number | null {
  const match = /^([1-9][0-9]{0,4})(m|h|d)$/.exec(text.trim());
  if (!match) return null;
  return Number(match[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "m" | "h" | "d"];
}
/** Milliseconds as the shortest of `1d`, `2h`, `30m`; null when it is none of those. */
export function everyText(ms: number): string | null {
  if (!Number.isInteger(ms) || ms <= 0) return null;
  for (const [unit, size] of [["d", 86_400_000], ["h", 3_600_000], ["m", 60_000]] as const) if (ms % size === 0 && ms / size <= 99_999) return `${ms / size}${unit}`;
  return null;
}
