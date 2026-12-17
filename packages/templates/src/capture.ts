import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { BUNDLE_LIMITS, CAPTURE_CONFIG_PATHS, CAPTURE_FILES, CAPTURE_MCP_SERVERS, CAPTURE_PRIVATE, CAPTURE_SCHEDULES, CAPTURE_SKILL_FILES, CONTROLCLAW_MCP_PREFIX, CONTROLCLAW_PLUGINS, MCP_PLACEHOLDER, MCP_REFERENCE, MAIN_SESSION, SCHEDULE_KEY_PREFIX, SCHEDULE_MESSAGE_MAX, everyText, isOpenclawJob, mcpArgName, mcpCommandName, secretNameProblem } from "./ids.js";
import { MCP_CA_ENV, mcpServers } from "./kinds/mcp.js";
import { jobDelivers, listJobs, type ListedJob } from "./kinds/schedule.js";
import { cli, configGet, jsonFrom, type Cli } from "./kinds/openclaw.js";
import type { Context } from "./kinds/types.js";
import { randomLooking, secretInText, tokenShapeIn } from "./secrets.js";
import { BUILTIN_SKILL_NAMES, SKILL_NAME } from "./skill-names.js";
import { isObject } from "./util.js";

/**
 * Save as template, on the agent: what this agent is set up with, read and reported as plain
 * facts (docs/features/agent-templates.md). Deterministic, and it only reads.
 *
 * This is NOT where anything is decided. The agent's user runs this, so whatever it prints could
 * have been written by a misled agent. The console takes it as a claim: it accepts only the kinds
 * of fact listed here, checks each one by its own rules, and builds the template's steps itself.
 * The scripts, lines, settings steps and to-do list of the agent's own template never come from
 * here; the console has its own copy of those.
 *
 * What is read: three instruction files in the workspace, the skills in the workspace, which
 * plugins someone installed (not their settings), a short list of OpenClaw settings, the scheduled
 * jobs that are a message to the agent, and the MCP servers without the values of their headers and
 * environment. What is never read: memory, what the agent knows about its person, its own identity
 * file, its notes about local tools, sessions, channel logins, keys.
 */

export type Observation = {
  /** Files of the workspace, by their path in it. */
  files: Array<{ path: string; executable: boolean; content: string }>;
  /** Plugins someone installed: the id, where it came from, and whether it is on. */
  plugins: Array<{ id: string; package: string; enabled: boolean }>;
  /** OpenClaw settings from the list below that are set. */
  config: Array<{ path: string; value: unknown }>;
  /** Scheduled jobs that are a message to the agent at a cron time or every so often. */
  schedules: Array<{ name: string; cron: string | null; every: string | null; timeZone: string | null; message: string; deliver: "announce" | "none"; enabled: boolean }>;
  /**
   * MCP servers. `url` is the scheme and host of the address only, and `rest` says there was more
   * (a path, a query). `command` is the program's name. `args` are the names of its options, with
   * `FILL_IN` wherever there was a value. Of a header or an `env` entry only the name is sent; its
   * value is sent when it is exactly a `${NAME}` reference to a secret and is null otherwise.
   */
  mcpServers: Array<{ name: string; url: string | null; rest: boolean; transport: string | null; command: string | null; args: string[]; headers: Record<string, string | null>; env: Record<string, string | null>; tools: { include?: string[]; exclude?: string[] } | null; enabled: boolean }>;
  /** One sentence for each thing that was not read or not sent. The agent's own words: shown as such. */
  leftOut: string[];
};

type Box = Pick<Context, "home" | "workspace"> & Cli;

const EXACT_REFERENCE = new RegExp(`^${MCP_REFERENCE.source}$`);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

/** A job as a fact for the console, or the reason it is not one a template can schedule. */
function scheduleFact(job: ListedJob, name: string, skip: (sentence: string) => unknown): Observation["schedules"][number] | { why: string } {
  const { schedule, payload, delivery } = job;
  if (payload?.kind !== "agentTurn" || typeof payload.message !== "string" || !payload.message.trim()) return { why: "it runs a command or a script, or is not a message to the agent" };
  if (payload.message.length > SCHEDULE_MESSAGE_MAX) return { why: `its message is longer than ${SCHEDULE_MESSAGE_MAX} characters` };
  // Checked here, before anything is sent: a key someone wrote into a job's message stays on the agent.
  if (payload.message.split("\n").some((line) => secretInText(line) !== null || keyLike(line))) return { why: "its message has something that looks like a key" };
  // A job runs on its own or in the agent's main conversation, which every agent has. One made in
  // another conversation (a group, another chat) belongs to that conversation.
  const inMain = job.sessionTarget === undefined || ["isolated", "current", "main", `session:${MAIN_SESSION}`].includes(job.sessionTarget as string);
  if (!inMain || (job.sessionKey !== undefined && job.sessionKey !== MAIN_SESSION)) return { why: "it belongs to one conversation, which another agent does not have" };
  const mode = delivery?.mode ?? "none";
  if (mode !== "announce" && mode !== "none") return { why: "it sends its answer to a web address" };
  const cron = schedule?.kind === "cron" && typeof schedule.expr === "string" && schedule.expr.trim().split(/\s+/).length === 5 ? schedule.expr.trim() : null;
  const every = schedule?.kind === "every" && typeof schedule.everyMs === "number" ? everyText(schedule.everyMs) : null;
  if (!cron && !every) return { why: "it runs once, on an event, or at a time a template cannot say" };
  // Which chat it answers in is this agent's own and is not sent: a job made in a conversation names that chat.
  if (mode === "announce" && ((delivery?.channel !== undefined && delivery.channel !== "last") || delivery?.to !== undefined)) skip(`The scheduled job "${name}" sends its answer to one chat of this agent. That chat was not read: on an agent made from the template the answer goes to that agent's own conversation.`);
  return { name, cron, every, timeZone: cron ? (typeof schedule?.tz === "string" ? schedule.tz : "UTC") : null, message: payload.message, deliver: jobDelivers(job) ? "announce" : "none", enabled: job.enabled !== false };
}

/** Whether a name or a word that is about to leave the agent looks like a key after all. */
const keyLike = (text: string) => tokenShapeIn(text) !== null || randomLooking(text) || text.split(/[^A-Za-z0-9+=]+/).some(randomLooking);
/** A host is words joined by dots (`api2.server1.region3.example.com`): each word is looked at by itself. */
const keyInHost = (host: string) => host.split(".").some((label) => tokenShapeIn(label) !== null || randomLooking(label));

/**
 * A command's arguments as a capture sends them: the names of its options, and `FILL_IN` wherever
 * there was a value. `-y pkg --token abc --region=eu` is `-y FILL_IN --token FILL_IN --region=FILL_IN`.
 * No value of an argument leaves the agent: it could be a key, an address with a key in it, or a
 * path that names a person. An option's name that looks like a key is a value too.
 */
export function argNames(args: string[]): string[] {
  return args.map((arg) => (keyLike(arg.split("=")[0] ?? "") ? MCP_PLACEHOLDER : mcpArgName(arg)));
}

/**
 * A server as a fact for the console: its name, its transport, the scheme and host of its address
 * or the name of its command, and the names of its options, headers and environment entries.
 * Nothing else: not the rest of the address, not a value. What still looks like a key is dropped here.
 */
function mcpFact(name: string, server: Record<string, unknown>, skip: (sentence: string) => unknown): Observation["mcpServers"][number] | null {
  if (keyLike(name)) {
    skip("An MCP server was not captured: its name looks like a key.");
    return null;
  }
  if (server.auth === "oauth" || isObject(server.oauth)) {
    skip(`The MCP server "${name}" signs in with OAuth and was not captured: someone has to sign in again on the agent the template is applied to.`);
    return null;
  }
  // Of a header or an env entry, its name. Its value only when it is exactly a reference to a secret.
  const names = (group: unknown, what: string): Record<string, string | null> =>
    Object.fromEntries(
      Object.entries(isObject(group) ? group : {}).flatMap(([key, value]) => {
        // Where the firewall's certificate is: the step puts it there itself on each agent.
        if (key === MCP_CA_ENV) return [];
        if (keyLike(key)) {
          skip(`The MCP server "${name}": ${what} whose name looks like a key was not sent.`);
          return [];
        }
        const reference = typeof value === "string" ? EXACT_REFERENCE.exec(value)?.[1] : undefined;
        return [[key, reference && !secretNameProblem(reference) ? (value as string) : null]];
      }),
    );
  let origin: string | null = null;
  let rest = false;
  if (typeof server.url === "string") {
    try {
      const url = new URL(server.url);
      if (keyInHost(url.hostname) || url.username || url.password) {
        skip(`The MCP server "${name}" was not captured: its address has a key or a password in it.`);
        return null;
      }
      origin = `${url.protocol}//${url.host}`;
      rest = url.pathname.replace(/\/+$/, "") !== "" || url.search !== "" || url.hash !== "";
    } catch {
      skip(`The MCP server "${name}" was not captured: its address could not be read.`);
      return null;
    }
  }
  // The program's own name: the first word of what is configured, without the folder it is in.
  // Whatever follows it in the same text (`mytool -p secret`) is arguments, and is not sent.
  const command = !origin && typeof server.command === "string" ? mcpCommandName(server.command) : null;
  const inCommand = !origin && typeof server.command === "string" ? server.command.trim().split(/\s+/).slice(1) : [];
  if (!origin && (!command || keyLike(command))) {
    skip(`The MCP server "${name}" has neither an address nor a command that could be sent, and was not captured.`);
    return null;
  }
  const other = Object.keys(server).filter((key) => !["url", "transport", "type", "headers", "command", "args", "env", "toolFilter", "enabled", "requestTimeoutMs", "connectionTimeoutMs", "supportsParallelToolCalls"].includes(key));
  if (other.length) skip(`These settings of the MCP server "${name}" were not read: ${other.filter((key) => !keyLike(key)).slice(0, 8).join(", ")}.`);
  const filter = isObject(server.toolFilter) ? server.toolFilter : null;
  const include = strings(filter?.include).filter((tool) => !keyLike(tool));
  const exclude = strings(filter?.exclude).filter((tool) => !keyLike(tool));
  return {
    name,
    url: origin,
    rest,
    transport: origin && typeof server.transport === "string" && ["streamable-http", "sse"].includes(server.transport) ? server.transport : null,
    command,
    args: origin ? [] : argNames([...inCommand, ...strings(server.args)]),
    headers: origin ? names(server.headers, "a header") : {},
    env: origin ? {} : names(server.env, "an environment entry"),
    tools: include.length || exclude.length ? { ...(include.length ? { include } : {}), ...(exclude.length ? { exclude } : {}) } : null,
    enabled: server.enabled !== false,
  };
}

const LEFT_OUT_LINES = 40;

class Collector {
  readonly files: Observation["files"] = [];
  private readonly lines: string[] = [];
  private more = 0;
  private bytes = 0;

  skip(sentence: string): false {
    if (this.lines.includes(sentence)) return false;
    if (this.lines.length < LEFT_OUT_LINES) this.lines.push(sentence.slice(0, 380));
    else this.more++;
    return false;
  }

  leftOut(): string[] {
    return this.more ? [...this.lines, `${this.more} more ${this.more === 1 ? "thing was" : "things were"} left out for the same kinds of reasons.`] : this.lines;
  }

  /** Adds a workspace file, or says why not. A link is never followed: only the agent's own files. */
  file(path: string, from: string): boolean {
    const stat = lstatSync(from, { throwIfNoEntry: false });
    if (!stat) return false;
    if (stat.isSymbolicLink() || !stat.isFile()) return this.skip(`${path} was left out: it is a link or a folder, not a file.`);
    if (stat.size > BUNDLE_LIMITS.fileBytes) return this.skip(`${path} was left out: it is larger than ${BUNDLE_LIMITS.fileBytes / 1024} KB.`);
    if (this.files.length >= BUNDLE_LIMITS.files - 8) return this.skip(`${path} was left out: a template has at most ${BUNDLE_LIMITS.files} files.`);
    if (this.bytes + stat.size > BUNDLE_LIMITS.totalBytes - 64 * 1024) return this.skip(`${path} was left out: the template would be larger than ${BUNDLE_LIMITS.totalBytes / 1024} KB.`);
    const content = readFileSync(from, "utf8");
    if (content.includes("\0") || content.includes("�")) return this.skip(`${path} was left out: it is not a text file.`);
    this.files.push({ path, executable: (stat.mode & 0o111) !== 0, content });
    this.bytes += stat.size;
    return true;
  }
}

/** Every file under a folder, as paths relative to it. Links are neither followed nor listed. Bounded. */
function filesUnder(dir: string, limit: number): string[] {
  const found: string[] = [];
  const walk = (folder: string, depth: number) => {
    let names: string[];
    try {
      names = readdirSync(folder).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (found.length >= limit) return;
      const path = join(folder, name);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isDirectory() && depth < 4) walk(path, depth + 1);
      else if (stat?.isFile()) found.push(relative(dir, path).split(sep).join("/"));
    }
  };
  walk(dir, 0);
  return found;
}

/** A read from OpenClaw that may not be there on this version: the answer, or null. */
async function ask(box: Box, args: string[]): Promise<unknown> {
  try {
    const result = await cli(box, args, 60_000);
    return result.code === 0 ? jsonFrom(result.stdout) : null;
  } catch {
    return null;
  }
}

/**
 * One skill of the agent's own, for saving it into the organization's skills: the files of
 * `<workspace>/skills/<name>` and nothing else of this agent. By the same rules as the skills of a
 * whole capture: a folder that is a link is not the workspace's own, a link inside it is not
 * followed, a file that is not text or too large is left out and named. A name that is not a
 * skill's name reads nothing: it cannot point outside the skills folder.
 */
export function observeSkill(box: Pick<Box, "workspace">, name: string): Pick<Observation, "files" | "leftOut"> & { found: boolean } {
  const out = new Collector();
  if (!SKILL_NAME.test(name) || name in {}) return { found: false, files: [], leftOut: [] };
  const dir = join(box.workspace, "skills", name);
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || lstatSync(join(box.workspace, "skills"), { throwIfNoEntry: false })?.isSymbolicLink()) {
    if (stat?.isSymbolicLink()) out.skip(`The skill "${name}" was not read: it is a link to somewhere else.`);
    return { found: false, files: [], leftOut: out.leftOut() };
  }
  // Files and folders whose name starts with a dot (`.git`, `.env`) are not part of a skill: not read, not counted.
  const all = filesUnder(dir, CAPTURE_SKILL_FILES * 40);
  const names = all.filter((file) => !file.split("/").some((part) => part.startsWith(".")));
  if (names.length < all.length) out.skip("Files and folders whose name starts with a dot were left out.");
  if (names.length > CAPTURE_SKILL_FILES) {
    out.skip(`The skill "${name}" was not read: it has more than ${CAPTURE_SKILL_FILES} files.`);
    return { found: true, files: [], leftOut: out.leftOut() };
  }
  for (const file of names) out.file(`skills/${name}/${file}`, join(dir, file));
  return { found: true, files: out.files, leftOut: out.leftOut() };
}

export async function observeAgent(box: Box): Promise<Observation> {
  const out = new Collector();
  const inWorkspace = (path: string) => join(box.workspace, path);
  const isDir = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

  // 1. The agent's instructions: these three names and no other file of the workspace root.
  for (const name of CAPTURE_FILES) out.file(name, inWorkspace(name));
  if (CAPTURE_PRIVATE.some((name) => lstatSync(inWorkspace(name), { throwIfNoEntry: false }))) out.skip("What the agent remembers, what it knows about its person, its identity and its notes on local tools (MEMORY.md, the memory folder, USER.md, IDENTITY.md, TOOLS.md) are never read.");

  // 2. Skills kept in the workspace. A skill folder that is a link is not the workspace's own.
  const skillsDir = inWorkspace("skills");
  let skills: string[] = [];
  try {
    skills = isDir(skillsDir) ? readdirSync(skillsDir).sort() : [];
  } catch {
    /* no skills folder */
  }
  for (const skill of skills) {
    if (!isDir(join(skillsDir, skill))) {
      if (lstatSync(join(skillsDir, skill), { throwIfNoEntry: false })?.isSymbolicLink()) out.skip(`The skill "${skill}" was left out: it is a link to somewhere else.`);
      continue;
    }
    const names = filesUnder(join(skillsDir, skill), CAPTURE_SKILL_FILES + 1);
    if (names.length > CAPTURE_SKILL_FILES) {
      out.skip(`The skill "${skill}" was left out: it has more than ${CAPTURE_SKILL_FILES} files.`);
      continue;
    }
    for (const name of names) out.file(`skills/${skill}/${name}`, join(skillsDir, skill, name));
  }

  // 3. Plugins someone installed. Their settings are not read: they hold account names, numbers and credentials.
  const plugins: Observation["plugins"] = [];
  const listed = (await ask(box, ["plugins", "list", "--json"])) as { plugins?: Array<{ id?: unknown; origin?: unknown; enabled?: unknown; trust?: { installSource?: unknown; installSpec?: unknown } }> } | null;
  if (!listed) out.skip("The plugins could not be listed, so none was read.");
  for (const plugin of listed?.plugins ?? []) {
    if (typeof plugin.id !== "string" || plugin.origin !== "global" || (CONTROLCLAW_PLUGINS as readonly string[]).includes(plugin.id)) continue;
    const spec = typeof plugin.trust?.installSpec === "string" ? plugin.trust.installSpec.replace(/^npm:/, "") : "";
    if (!spec) {
      out.skip(`The plugin "${plugin.id}" was left out: where it was installed from could not be read.`);
      continue;
    }
    plugins.push({ id: plugin.id, package: plugin.trust?.installSource === "clawhub" ? `clawhub:${spec.replace(/^clawhub:/, "")}` : spec, enabled: plugin.enabled !== false });
    out.skip(`The settings of the plugin "${plugin.id}" are not read. Set them on the agent the template is applied to.`);
  }

  // 4. The OpenClaw settings on the list, when they are set.
  const config: Observation["config"] = [];
  for (const path of CAPTURE_CONFIG_PATHS) {
    const value = await configGet(box, path).catch(() => undefined);
    if (value !== undefined && value !== null) config.push({ path, value });
  }

  // 5. MCP servers: the shape of each and the names of its headers and environment, never a value.
  // ControlClaw's own servers are on every agent and say nothing about this one.
  const servers: Observation["mcpServers"] = [];
  const saved = await mcpServers(box).catch(() => null);
  if (!saved) out.skip("The MCP servers could not be read, so none was captured.");
  for (const [name, server] of Object.entries(saved ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (name.startsWith(CONTROLCLAW_MCP_PREFIX)) continue;
    if (servers.length >= CAPTURE_MCP_SERVERS) {
      out.skip(`The MCP server "${name}" was left out: a capture takes at most ${CAPTURE_MCP_SERVERS} servers.`);
      continue;
    }
    const fact = mcpFact(name, server, (sentence) => out.skip(sentence));
    if (fact) servers.push(fact);
  }

  // 6. Named, not read: skills outside the workspace.
  const skillList = (await ask(box, ["skills", "list", "--json"])) as { skills?: unknown } | unknown[] | null;
  for (const skill of (Array.isArray(skillList) ? skillList : Array.isArray((skillList as { skills?: unknown } | null)?.skills) ? (skillList as { skills: unknown[] }).skills : []) as Array<{ name?: unknown; source?: unknown }>)
    if (typeof skill?.name === "string" && skill.source === "openclaw-managed" && !BUILTIN_SKILL_NAMES.includes(skill.name)) out.skip(`The skill "${skill.name}" is installed outside the workspace and is not read. Install it again on the agent the template is applied to, or add a script step that does.`);

  // 7. Scheduled jobs that are a message to the agent. OpenClaw's own jobs, and any job another
  // program declared, have a key that is not ours and are not this agent's setup.
  const schedules: Observation["schedules"] = [];
  const jobs = await listJobs(box, 60_000).catch(() => null);
  if (!jobs) out.skip("The scheduled jobs could not be read, so none was captured.");
  for (const job of jobs ?? []) {
    const name = typeof job.name === "string" ? job.name : "";
    const key = typeof job.declarationKey === "string" ? job.declarationKey : "";
    if (!name || isOpenclawJob(name)) continue;
    if (keyLike(name) || secretInText(name) !== null) {
      out.skip("A scheduled job was not captured: its name looks like a key.");
      continue;
    }
    // Declared by a plugin or another program, which makes it again by itself: said, not passed over.
    if (key && !key.startsWith(SCHEDULE_KEY_PREFIX)) {
      out.skip(`The scheduled job "${name}" was not captured: a plugin or another program made it and keeps it, not a person or a template.`);
      continue;
    }
    const fact = scheduleFact(job, name, (sentence) => out.skip(sentence));
    if ("why" in fact) out.skip(`The scheduled job "${name}" was not captured: ${fact.why}. Schedule it again on the new agent, or add a script step that does.`);
    else if (schedules.some((s) => s.name === name)) out.skip(`A second scheduled job called "${name}" was not captured: a template has one job under a name.`);
    else if (schedules.length >= CAPTURE_SCHEDULES) out.skip(`The scheduled job "${name}" was left out: a capture takes at most ${CAPTURE_SCHEDULES} jobs.`);
    else schedules.push(fact);
  }

  return { files: out.files, plugins, config, schedules, mcpServers: servers, leftOut: out.leftOut() };
}
