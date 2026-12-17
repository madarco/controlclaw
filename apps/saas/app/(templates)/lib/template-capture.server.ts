import "server-only";
import { and, eq, ne, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { rawSteps, renderTemplate, type RawStep } from "@controlclaw/templates/render";
import { mergeCaptureSession } from "@controlclaw/templates/capture-merge";
import { templateSummary, type TemplateSummary } from "@controlclaw/templates/summary";
import { bundlePathProblem, bundleSecrets, loadBundle, usedBundleNames, type BundleFile } from "@controlclaw/templates/bundle";
import { BUNDLE_LIMITS, CAPTURE_CONFIG_PATHS, CAPTURE_FILES, CAPTURE_MCP_SERVERS, CAPTURE_PRIVATE, CAPTURE_SCHEDULES, CONTROLCLAW_MCP_PREFIX, CONTROLCLAW_PLUGINS, HIDDEN_CHARACTERS, MCP_NAME, MCP_PLACEHOLDER, MCP_REFERENCE, SCHEDULE_NAME, bundlePath, capturePrivatePath, fillVars, isOpenclawJob, mcpArgName, mcpCommandName, scheduleKey, secretNameProblem } from "@controlclaw/templates/ids";
import { parseTemplate, TemplateError, type Todo } from "@controlclaw/templates/schema";
import { BUILTIN_SKILL_NAMES, SKILL_NAME, carriedSkillFolder } from "@controlclaw/templates/skill-names";
import systemFiles from "@/lib/templates/system-files.generated.json";
import { cuid, db } from "@/lib/db";
import { egressRule } from "@/lib/db/schema/mitm";
import { securityRule } from "@/lib/db/schema/permissions";
import { vm, vmConfig, type VmConfigMetadata } from "@/lib/db/schema/vm";
import { member } from "@/lib/db/schema/auth";
import { doctorSession } from "@/lib/db/schema/doctor";
import { emit } from "@/lib/events";
import type { MemberRole } from "@/lib/permissions";
import { agentMailboxRef, mailboxMode, readEmailRulesForOrg } from "@/app/(email)/lib/email-rules.server";
import { mayApply } from "./apply-grant.server";
import { checkBundle, readOrgBundle } from "./org-templates.server";
import { SettingStepError, prepareSetting, valuesHash } from "./setting-tools.server";
import { STEPS2_FEATURE, isOrgTemplateId, templateName } from "./system-templates";
import { pokeAgent } from "./template-apply.server";
import { CAPTURE_GAP_SECONDS, CAPTURE_KEEP_MINUTES, CAPTURE_WAIT_MINUTES, CAPTURES_PER_HOUR, type CaptureAgent, type CaptureBody, type CaptureDraft, type CaptureSessionBody, type CaptureSessionPack, type CaptureView, type Observed } from "./template-capture.schema";

/**
 * Save as template (docs/features/agent-templates.md): an owner or admin asks an agent to read its
 * own setup; the agent sends it; the console adds the ControlClaw settings only it knows and keeps
 * the result as a draft for the editor. Nothing is a template until the person saves it there.
 *
 * - Only an owner or admin starts it, and the agent's answer is taken only for the request that is
 *   waiting. An agent cannot hand in a draft by itself.
 * - The draft is the agent's own text (its instructions, its skills). It comes to ControlClaw
 *   because a person asked for a template of it, and a template is kept by ControlClaw; the button
 *   says so before anything is read. It is kept with the agent for an hour and removed when the
 *   template is saved or the draft is discarded.
 * - What the agent sends is text for a person to read and edit. It is never run or applied from
 *   here: saving goes through the same check as any template.
 */

type Actor = { userId: string; organizationId: string; memberRole: MemberRole };
type Capture = NonNullable<VmConfigMetadata["templateCapture"]>;
export const CAPTURE_FEATURE = "templates_capture";

const minutesSince = (at: string, now: Date) => (now.getTime() - new Date(at).getTime()) / 60_000;
const merged = (fields: Partial<VmConfigMetadata>, remove: Array<keyof VmConfigMetadata> = []) =>
  remove.reduce((value, key) => sql`(${value}) - ${key}::text`, sql`coalesce(${vmConfig.metadata}, '{}'::jsonb) || ${JSON.stringify(fields)}::jsonb`);

/** The capture as it stands now: one that was asked too long ago has failed, a draft kept too long is gone. */
function current(metadata: VmConfigMetadata | null | undefined, now = new Date()): Capture | null {
  const capture = metadata?.templateCapture;
  if (!capture) return null;
  if (capture.state === "asked" && minutesSince(capture.at, now) >= CAPTURE_WAIT_MINUTES) return { ...capture, state: "failed" };
  if (minutesSince(capture.at, now) >= CAPTURE_KEEP_MINUTES) return null;
  return capture;
}

/**
 * Removes a draft, or a capture that failed, once it is an hour old: "removed after an hour" is
 * what the person was told, and the agent's text must not stay here unseen. Called when the agent
 * asks (at least every quarter of an hour) and when its card is drawn; `sweepCaptureDrafts` does the
 * same for every agent from a cron.
 */
export async function sweepCapture(vmId: string, metadata: VmConfigMetadata | null | undefined, now = new Date()): Promise<void> {
  const capture = metadata?.templateCapture;
  if (!capture || minutesSince(capture.at, now) < CAPTURE_KEEP_MINUTES) return;
  await db.update(vmConfig).set({ metadata: merged({}, ["templateCapture"]) }).where(and(eq(vmConfig.vmId, vmId), sql`${vmConfig.metadata}->'templateCapture'->>'id' = ${capture.id}`, sql`${vmConfig.metadata}->'templateCapture'->>'at' = ${capture.at}`));
}

/**
 * The same, for every agent, from the quarter-hourly cron (`permission-requests-expire` on Vercel Cron, `(requests)/lib/expire.server.ts`): an
 * agent that is stopped never asks and nobody opens its card, and its draft must go all the same.
 */
export async function sweepCaptureDrafts(now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - CAPTURE_KEEP_MINUTES * 60_000).toISOString();
  const rows = await db
    .update(vmConfig)
    .set({ metadata: sql`${vmConfig.metadata} - 'templateCapture'` })
    .where(sql`${vmConfig.metadata} ? 'templateCapture' and (${vmConfig.metadata}->'templateCapture'->>'at')::timestamptz < ${before}::timestamptz`)
    .returning({ id: vmConfig.id });
  return rows.length;
}

/** The request to hand to the agent: asked, and not yet answered or too old. */
export function captureToHandOut(metadata: VmConfigMetadata | null | undefined, now = new Date()): { id: string } | null {
  const capture = current(metadata, now);
  return capture?.state === "asked" ? { id: capture.id } : null;
}

export function captureView(metadata: VmConfigMetadata | null | undefined, agent: { features: string[] | null; status: string }, memberRole: MemberRole | null | undefined, now = new Date()): CaptureView | null {
  if (!memberRole || !mayApply(memberRole)) return null;
  const blocked = agent.status !== "running" ? ("not-running" as const) : !agent.features?.includes(CAPTURE_FEATURE) ? ("old-software" as const) : null;
  const capture = current(metadata, now);
  return { can: !blocked && capture?.state !== "asked", blocked, state: capture?.state ?? "none", at: capture?.at ?? null, problems: capture?.state === "failed" ? (capture.problems ?? []) : [], readsJobsAndServers: !!agent.features?.includes(STEPS2_FEATURE) };
}

async function agentOf(organizationId: string, vmId: string) {
  const [row] = await db
    .select({ vm, metadata: vmConfig.metadata, configId: vmConfig.id })
    .from(vm)
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")))
    .limit(1);
  if (!row) throw new ORPCError("NOT_FOUND");
  if (!row.configId) await db.insert(vmConfig).values({ id: cuid(), vmId, metadata: {} }).onConflictDoNothing();
  return { vm: row.vm, metadata: row.metadata ?? {} };
}

/**
 * The organization's agents for "New template, from an agent" on the Templates page: each with
 * where Save as template stands for it, by the same view its own page shows. Owners and admins.
 */
export async function captureAgents(actor: Actor, now = new Date()): Promise<CaptureAgent[]> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const rows = await db
    .select({ id: vm.id, name: vm.name, status: vm.status, software: vm.software, metadata: vmConfig.metadata })
    .from(vm)
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.organizationId, actor.organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")))
    .limit(1000);
  // In the order of the names that are shown, which are the display names where an agent has one.
  return rows
    .flatMap((row) => {
      const capture = captureView(row.metadata, { features: row.software?.features ?? null, status: row.status }, actor.memberRole, now);
      return capture ? [{ vmId: row.id, name: row.metadata?.displayName || row.name, capture }] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * An owner or admin presses Save as template: the agent is asked to read its setup. Changes nothing
 * on the agent. A draft that is waiting is replaced only when the person said so (`replace`), and an
 * agent is not asked more often than it can reasonably answer: each ask costs it a dozen commands.
 */
export async function startCapture(actor: Actor, vmId: string, options: { replace?: boolean } = {}, now = new Date()): Promise<void> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const agent = await agentOf(actor.organizationId, vmId);
  if (agent.vm.status !== "running") throw new ORPCError("BAD_REQUEST", { message: "The agent has to be running." });
  if (!agent.vm.software?.features?.includes(CAPTURE_FEATURE)) throw new ORPCError("BAD_REQUEST", { message: "Update this agent first: its software doesn't support Save as template yet." });
  const have = current(agent.metadata, now);
  if (have?.state === "asked") return;
  if (have?.state === "ready" && !options.replace) throw new ORPCError("CONFLICT", { message: "A draft of this agent is waiting. Open it, or discard it first." });
  const starts = agent.metadata.templateCaptureStarts;
  const inHour = starts && minutesSince(starts.since, now) < 60 ? starts : null;
  if (inHour && (now.getTime() - new Date(inHour.last).getTime()) / 1000 < CAPTURE_GAP_SECONDS) throw new ORPCError("TOO_MANY_REQUESTS", { message: "This agent was asked a moment ago. Try again in a minute." });
  if (inHour && inHour.count >= CAPTURES_PER_HOUR) throw new ORPCError("TOO_MANY_REQUESTS", { message: `An agent can be asked for its setup ${CAPTURES_PER_HOUR} times an hour. Try again later.` });
  // Counted and asked in one statement, and only if nobody counted in between: two presses at once are one ask.
  const asked = await db
    .update(vmConfig)
    .set({
      metadata: merged({
        templateCapture: { id: cuid(), at: now.toISOString(), byUserId: actor.userId, state: "asked" },
        templateCaptureStarts: { since: inHour?.since ?? now.toISOString(), count: (inHour?.count ?? 0) + 1, last: now.toISOString() },
      }),
    })
    .where(and(eq(vmConfig.vmId, vmId), sql`coalesce(${vmConfig.metadata}->'templateCaptureStarts'->>'last', '') = ${starts?.last ?? ""}`, sql`coalesce(${vmConfig.metadata}->'templateCapture'->>'id', '') = ${agent.metadata.templateCapture?.id ?? ""}`))
    .returning({ id: vmConfig.id });
  if (!asked.length) throw new ORPCError("TOO_MANY_REQUESTS", { message: "This agent was asked a moment ago. Try again in a minute." });
  await pokeAgent(agent.vm);
}

/** Drops the draft, or stops waiting for one. */
export async function discardCapture(actor: Actor, vmId: string): Promise<void> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  await agentOf(actor.organizationId, vmId);
  await db.update(vmConfig).set({ metadata: merged({}, ["templateCapture"]) }).where(eq(vmConfig.vmId, vmId));
}

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "agent";
/** Text the agent sent, made safe to show in a sentence of ours: one line, bounded, nothing hidden. */
const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(new RegExp(HIDDEN_CHARACTERS.source, "gu"), "");
const shown = (text: string) => clean(text).slice(0, 80);
const RULE_LIMIT = 60;

/** A draft being put together: steps with unique ids, files by path, and the console's own list of what it left out. */
class Draft {
  readonly steps: RawStep[] = [];
  readonly files = new Map<string, BundleFile>();
  readonly leftOut: string[] = [];
  readonly fromAgent: string[] = [];
  readonly agentPlugins: CaptureDraft["agentPlugins"] = [];
  readonly agentSettings: CaptureDraft["agentSettings"] = [];
  readonly agentSteps: NonNullable<CaptureDraft["agentSteps"]> = [];
  readonly todo: Todo[] = [];
  private readonly ids = new Set<string>();
  bytes = 0;

  id(wanted: string): string {
    let id = slug(wanted);
    for (let n = 2; this.ids.has(id); n++) id = `${slug(wanted)}-${n}`;
    this.ids.add(id);
    return id;
  }
  keepId(id: string): string {
    this.ids.add(id);
    return id;
  }
  put(file: BundleFile): void {
    this.files.set(file.path, file);
    this.bytes += Buffer.byteLength(file.content, "utf8");
  }
  skip(line: string): void {
    if (!this.leftOut.includes(line) && this.leftOut.length < 80) this.leftOut.push(line);
  }
}

/**
 * Whether a file the agent sent may be part of a draft, and under which name: one of the three
 * instruction files, or a file of a skill in the workspace. Never one of the private files, whatever
 * step or folder names it. A skill has a skill's name, never the name of one ControlClaw installs
 * on every agent, and no file whose name starts with a dot (`.env`).
 */
function agentFile(path: string): { path: string; skill: string | null } | { why: string } {
  const general = `a draft takes only ${CAPTURE_FILES.join(", ")} and the files of the workspace's skills. It never takes the agent's memory or what it knows about its person`;
  const parts = path.split("/");
  if (parts.some((part) => (CAPTURE_PRIVATE as readonly string[]).includes(part))) return { why: general };
  if ((CAPTURE_FILES as readonly string[]).includes(path)) return { path, skill: null };
  if (parts[0] !== "skills" || parts.length < 3 || workspaceProblem(path) || bundlePathProblem(`files/${path}`)) return { why: general };
  const name = parts[1]!;
  if (!SKILL_NAME.test(name) || name in {}) return { why: "its folder is not a skill's name (lowercase letters, digits and dashes)" };
  if (BUILTIN_SKILL_NAMES.includes(name)) return { why: `${name} is the name of a skill that comes with every agent. A template cannot carry another under that name` };
  if (parts.slice(2).some((part) => part.startsWith("."))) return { why: "a draft takes no file of a skill whose name starts with a dot" };
  return { path, skill: name };
}
const workspaceProblem = (path: string) => path.startsWith("/") || path.startsWith("~") || path.split("/").some((part) => part === "" || part === "." || part === "..");

/** Why a file's text cannot be in a template, by the same rules a saved template is held to; null when it can. */
export function textProblem(file: BundleFile): string | null {
  if (Buffer.byteLength(file.content, "utf8") > BUNDLE_LIMITS.fileBytes) return `it is larger than ${BUNDLE_LIMITS.fileBytes / 1024} KB`;
  if (file.content.includes("\0") || file.content.includes("\ufffd")) return "it is not a text file";
  const lines = file.content.split("\n");
  const hidden = lines.findIndex((line) => HIDDEN_CHARACTERS.test(line));
  if (hidden >= 0) return `line ${hidden + 1} has a character that cannot be seen or that changes the direction of the text`;
  const secret = bundleSecrets([file])[0];
  if (secret) return `${secret.replace(/^[^:]*: /, "").split(". A template holds")[0]}. Take it out on the agent and capture again, or write the file here without it`;
  return null;
}

/** The settings a draft may take from an agent, each with the shape its value must have. None can widen what an agent may do or reach. */
const word = (v: unknown) => typeof v === "string" && /^[a-z][a-z0-9-]{0,19}$/.test(v);
/** OpenClaw 2026.11.x's heartbeat tool; who may use it follows the model, not the template. */
const HEARTBEAT_TOOL = "heartbeat_respond";
const CONFIG_VALUES: Record<(typeof CAPTURE_CONFIG_PATHS)[number], (value: unknown) => boolean> = {
  "agents.defaults.thinkingDefault": word,
  "agents.defaults.reasoningDefault": word,
  "agents.defaults.fastModeDefault": (v) => typeof v === "boolean" || word(v),
  "agents.defaults.verboseDefault": (v) => typeof v === "boolean" || word(v),
  "agents.defaults.timeoutSeconds": (v) => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 86_400,
  "tools.deny": (v) => Array.isArray(v) && v.length >= 1 && v.length <= 100 && v.every((item) => typeof item === "string" && /^[A-Za-z0-9_.:*-]{1,80}$/.test(item)),
  "messages.responsePrefix": (v) => typeof v === "string" && v.length <= 80 && !/[\r\n]/.test(v) && !HIDDEN_CHARACTERS.test(v),
  "messages.visibleReplies": (v) => typeof v === "boolean" || word(v),
};
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const valueText = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value)).slice(0, 300);

const text = (value: unknown, max: number): string | null => (typeof value === "string" && value.length <= max ? value : null);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** Why a step ControlClaw built from the agent's facts is not one a template can hold, by the schema every template is held to; null when it is. */
function stepProblem(step: RawStep, withSteps: RawStep[] = []): string | null {
  try {
    parseTemplate({ name: "draft", steps: [...withSteps, step] });
    return null;
  } catch (error) {
    if (!(error instanceof TemplateError)) throw error;
    return (error.problems[0] ?? "it is not a step a template can hold").replace(/^step "[^"]*": /, "").replace(/^its job runs/, "it runs").slice(0, 200);
  }
}

/**
 * The agent's scheduled jobs, as `openclaw.schedule` steps. Each is a claim: ControlClaw takes the
 * six facts a step has, builds the step itself and holds it to the schema. A job the agent's
 * template already schedules keeps the template's step.
 */
function scheduleSteps(observed: Observed, draft: Draft, baseJobs: Set<string>, baseName: string | null): void {
  let taken = 0;
  for (const raw of observed.schedules) {
    const job = isRecord(raw) ? raw : {};
    const name = text(job.name, 60);
    if (!name || !SCHEDULE_NAME.test(name) || isOpenclawJob(name)) {
      draft.skip(`A scheduled job the agent named${name ? `, "${shown(name)}",` : ""} was not used. A template's job name is one line of letters, digits, spaces and dashes.`);
      continue;
    }
    // By the identity OpenClaw's scheduler keeps a job under: "Daily report" and "daily-report" are one job.
    if (baseJobs.has(scheduleKey(name))) {
      draft.skip(`The scheduled job "${name}" is in the draft as ${baseName ?? "the template"} has it. What this agent has under that name was not used.`);
      continue;
    }
    if (taken >= CAPTURE_SCHEDULES) {
      draft.skip(`The scheduled job "${name}" was left out: a draft takes at most ${CAPTURE_SCHEDULES} jobs from an agent.`);
      continue;
    }
    const spec = {
      name,
      ...(typeof job.cron === "string" ? { cron: job.cron } : {}),
      ...(typeof job.every === "string" ? { every: job.every } : {}),
      ...(typeof job.timeZone === "string" && typeof job.cron === "string" ? { timeZone: job.timeZone } : {}),
      message: typeof job.message === "string" ? job.message : "",
      ...(job.deliver === "none" ? { deliver: "none" } : {}),
      ...(job.enabled === false ? { enabled: false } : {}),
    };
    const step: RawStep = { id: "", title: `Schedule ${name}`.slice(0, 80), "openclaw.schedule": spec };
    // Held to the template's rules together with the jobs the draft already has: how many, and how close.
    const have = draft.steps.filter((s) => s["openclaw.schedule"]);
    const problem = stepProblem({ ...step, id: "job" }) ?? stepProblem({ ...step, id: "this-job" }, have);
    if (problem) {
      draft.skip(`The scheduled job "${name}" was left out: ${problem}.`);
      continue;
    }
    step.id = draft.id(`job-${name}`);
    baseJobs.add(scheduleKey(name));
    draft.steps.push(step);
    draft.agentSteps.push({ step: step.id, what: `The scheduled job "${name}": its time and its message are the agent's. The agent follows the message by itself.` });
    taken++;
  }
}

/** `HUBSPOT` and `Authorization` as `HUBSPOT_AUTHORIZATION`: the name a secret gets when the agent sent none. */
const secretName = (...parts: string[]) => parts.join("_").toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/^(?=[0-9])/, "S_").slice(0, 60);
const EXACT_REFERENCE = new RegExp(`^${MCP_REFERENCE.source}$`);

/**
 * The agent's MCP servers, as `openclaw.mcp` steps. What a draft takes from the agent's word is a
 * server's name, its transport, the scheme and host of its address or the name of its command, the
 * names of its options, and the names of its headers and `env` entries. Nothing else, whatever the
 * agent sent: the rest of an address and every argument's value become `FILL_IN` for a person to
 * write, and every header or `env` value becomes a reference to a secret a person adds. A key is as
 * often in an address's path or in an argument as in a header.
 */
function mcpSteps(observed: Observed, draft: Draft, baseServers: Set<string>, baseName: string | null): void {
  let taken = 0;
  for (const raw of observed.mcpServers) {
    const server = isRecord(raw) ? raw : {};
    const name = text(server.name, 63);
    if (!name || !MCP_NAME.test(name) || name in {} || name.startsWith(CONTROLCLAW_MCP_PREFIX)) {
      draft.skip(`An MCP server the agent named${name ? `, "${shown(name)}",` : ""} was not used: its name is not one a template's server can have.`);
      continue;
    }
    if (baseServers.has(name)) {
      draft.skip(`The MCP server "${name}" is in the draft as ${baseName ?? "the template"} has it. What this agent has under that name was not used.`);
      continue;
    }
    if (taken >= CAPTURE_MCP_SERVERS) {
      draft.skip(`The MCP server "${name}" was left out: a draft takes at most ${CAPTURE_MCP_SERVERS} servers from an agent.`);
      continue;
    }
    const stdio = typeof server.command === "string";
    const toFill: string[] = [];
    // Of an address: its scheme and host. A path, a query or a fragment the agent sent all the same is not copied.
    let url: string | null = null;
    if (!stdio && typeof server.url === "string") {
      try {
        const parsed = new URL(server.url);
        const more = server.rest === true || parsed.pathname.replace(/\/+$/, "") !== "" || parsed.search !== "" || parsed.hash !== "";
        url = `${parsed.protocol}//${parsed.host}${more ? `/${MCP_PLACEHOLDER}` : ""}`;
        if (more) toFill.push("the rest of its address");
      } catch {
        url = null;
      }
    }
    // Of a command: the program's name, and the names of its options.
    // Whatever follows the first word of a command the agent sent is arguments, and none of it is copied.
    const command = stdio ? mcpCommandName(server.command as string) : null;
    const inCommand = stdio ? (server.command as string).trim().split(/\s+/).slice(1) : [];
    const args = stdio ? [...inCommand, ...(Array.isArray(server.args) ? server.args : [])].slice(0, 40).map((arg) => (typeof arg === "string" ? mcpArgName(arg) : MCP_PLACEHOLDER)) : [];
    const values = args.filter((arg) => arg.includes(MCP_PLACEHOLDER)).length;
    if (values) toFill.push(values === 1 ? "the value of one argument" : `the values of ${values} arguments`);
    const needs: string[] = [];
    const unread: string[] = [];
    // A header or an `env` entry: its name, with a reference in place of whatever its value is.
    const referenced = (group: unknown, prefix: string | null) =>
      Object.fromEntries(
        Object.entries(isRecord(group) ? group : {})
          .slice(0, 30)
          .map(([key, value]) => {
            const sent = typeof value === "string" ? EXACT_REFERENCE.exec(value)?.[1] : undefined;
            const made = [secretName(...(prefix ? [prefix, key] : [key])), secretName(name, key), secretName("TEMPLATE", name, key)].find((candidate) => !secretNameProblem(candidate)) ?? "";
            const secret = sent && !secretNameProblem(sent) ? sent : made;
            if (secret !== sent) unread.push(key);
            if (secret && !needs.includes(`secret:${secret}`)) needs.push(`secret:${secret}`);
            return [key, `\${${secret}}`];
          }),
      );
    const headers = stdio ? {} : referenced(server.headers, name);
    const env = stdio ? referenced(server.env, null) : {};
    const tools = isRecord(server.tools) ? server.tools : null;
    const spec = {
      name,
      ...(stdio ? { command, ...(args.length ? { args } : {}), ...(Object.keys(env).length ? { env } : {}) } : { url, ...(typeof server.transport === "string" ? { transport: server.transport } : {}), ...(Object.keys(headers).length ? { headers } : {}) }),
      ...(tools && (Array.isArray(tools.include) || Array.isArray(tools.exclude)) ? { tools: { ...(Array.isArray(tools.include) ? { include: tools.include } : {}), ...(Array.isArray(tools.exclude) ? { exclude: tools.exclude } : {}) } } : {}),
      ...(server.enabled === false ? { enabled: false } : {}),
    };
    const step: RawStep = { id: "", title: `Add the MCP server ${name}`.slice(0, 80), "openclaw.mcp": spec, ...(needs.length ? { needs } : {}) };
    const problem = stepProblem({ ...step, id: "server" });
    if (problem) {
      draft.skip(`The MCP server "${name}" was left out: ${problem}.`);
      continue;
    }
    step.id = draft.id(`mcp-${name}`);
    baseServers.add(name);
    draft.steps.push(step);
    const fill = toFill.length ? ` Not read, and to write in the step before you save: ${toFill.join(" and ")}, where it says ${MCP_PLACEHOLDER}.` : "";
    draft.agentSteps.push({
      step: step.id,
      what: (stdio ? `The MCP server "${name}": a command that runs on the agent, as the agent's own user. The command's name and the names of its options are the agent's word.` : `The MCP server "${name}": an address the agent sends requests to and takes tools from. The host is the agent's word.`) + fill,
    });
    if (unread.length) draft.skip(`The MCP server "${name}": the value of ${unread.map((key) => `"${shown(key)}"`).join(", ")} was not read. No value is read, secret or not. The step refers to a secret instead: add each under Secrets, or write a plain value in its place here.`);
    for (const need of needs) {
      const secret = need.slice(7);
      if (/^[A-Z][A-Z0-9_]{1,63}$/.test(secret) && !draft.todo.some((item) => item.secret === secret) && draft.todo.length < 20)
        draft.todo.push({ id: draft.id(`secret-${secret}`), title: `Add the secret ${secret}`.slice(0, 80), why: `The MCP server ${name} is given it. The template holds no value for it.`.slice(0, 160), go: "add-secret", secret, optional: false });
    }
    taken++;
  }
}
/** ControlClaw's own copy of the template an agent has: a system template's files, or the organization's as that agent was given them. */
async function baseOf(organizationId: string, metadata: VmConfigMetadata | null | undefined): Promise<{ id: string; name: string; files: BundleFile[] } | { missing: string } | null> {
  const id = metadata?.templateApply ? metadata.template : null;
  if (!id || id === "blank") return null;
  if (isOrgTemplateId(id)) {
    const kept = metadata?.templateSnapshots?.[id];
    const bundle = kept ? await readOrgBundle(organizationId, id) : null;
    if (!kept || !bundle || bundle.hash !== kept.hash) return { missing: kept?.name ?? "the agent's template" };
    return { id, name: kept.name, files: bundle.files };
  }
  const files = (systemFiles as Record<string, BundleFile[]>)[id];
  // A template this release has no copy of: said, like an organization's template that was deleted.
  return files ? { id, name: templateName(id) ?? id, files } : { missing: templateName(id) ?? shown(id) };
}

/**
 * The agent's own ControlClaw settings that a template can set, as steps: its internet and security
 * rules, a narrowed "edit ControlClaw settings" and a narrowed mailbox. Read from the console's own
 * data, never from the agent. A step the base template already has is not added twice.
 */
/**
 * The agent's own Auto approve rules, from `security_rule`: the console's own, or the copy of the
 * firewall's list when it keeps them (`mirrorAutoApproveRules`, in its order).
 */
async function securityRulesOf(agent: { id: string; organizationId: string }) {
  return db.select().from(securityRule).where(and(eq(securityRule.organizationId, agent.organizationId), eq(securityRule.vmId, agent.id))).orderBy(securityRule.priority).limit(RULE_LIMIT + 1);
}

async function liveSettings(agent: { id: string; name: string; organizationId: string; agentMcp: string | null }, draft: Draft, have: Set<string>): Promise<void> {
  const add = (wanted: string, title: string, tool: string, values: Record<string, unknown>, what: string) => {
    if (have.has(`${tool}:${valuesHash(values)}`)) return;
    try {
      prepareSetting(agent, tool, values, wanted);
      draft.steps.push({ id: draft.id(wanted), title: title.slice(0, 80), "controlclaw.setting": { tool, values } });
      have.add(`${tool}:${valuesHash(values)}`);
    } catch (error) {
      if (!(error instanceof SettingStepError)) throw error;
      draft.skip(`${what} is not in the draft: a template cannot set it.`);
    }
  };
  const [egress, security] = await Promise.all([
    db.select().from(egressRule).where(and(eq(egressRule.organizationId, agent.organizationId), eq(egressRule.vmId, agent.id))).orderBy(egressRule.priority).limit(RULE_LIMIT + 1),
    securityRulesOf(agent),
  ]);
  if (egress.length > RULE_LIMIT) draft.skip(`This agent has more than ${RULE_LIMIT} internet rules of its own. Only the first ${RULE_LIMIT} were looked at.`);
  if (security.length > RULE_LIMIT) draft.skip(`This agent has more than ${RULE_LIMIT} security rules of its own. Only the first ${RULE_LIMIT} were looked at.`);
  for (const rule of egress.slice(0, RULE_LIMIT)) {
    const what = `The internet rule for ${rule.matchDomain}`;
    // Only what a template's rule can be: on, through the firewall, any port, not reviewed by AI.
    if (!rule.enabled || rule.exit !== "firewall" || rule.matchPort !== null || rule.aiReview) draft.skip(`${what} is not in the draft. It is off, or uses a port, another exit or AI review, which a template's rule cannot have.`);
    else add(`rule-${rule.matchDomain}`, `${rule.effect === "allow" ? "Allow" : rule.effect === "block" ? "Block" : "Ask before"} ${rule.matchDomain}`, "egress_create_rule", { name: rule.name, matchDomain: rule.matchDomain, ...(rule.matchPath ? { matchPath: rule.matchPath } : {}), ...(rule.matchMethod ? { matchMethod: rule.matchMethod } : {}), effect: rule.effect, priority: rule.priority }, what);
  }
  for (const rule of security.slice(0, RULE_LIMIT)) {
    const what = `The security rule "${rule.name}"`;
    if (!rule.enabled) draft.skip(`${what} is not in the draft: it is off.`);
    else add(`security-${rule.name}`, `Security rule: ${rule.name}`, "security_create_rule", { name: rule.name, ...(rule.description ? { description: rule.description } : {}), kinds: rule.kinds, ...(rule.titleLike ? { titleLike: rule.titleLike, titleMatch: rule.titleMatch } : {}), effect: rule.effect, priority: rule.priority }, what);
  }
  if (agent.agentMcp === "read" || agent.agentMcp === "off") add("controlclaw-tools", agent.agentMcp === "off" ? "Turn off editing ControlClaw settings" : "Let the agent read its ControlClaw settings, not change them", "agent_tools_set_mode", { mode: agent.agentMcp }, "The agent's ControlClaw tools setting");
  // The mailbox's mode is on the firewall: what it last said, never waited for. Not known is said, not skipped.
  const mailbox = await agentMailboxRef(agent.organizationId, agent.id).catch(() => null);
  if (!mailbox) return;
  const rules = await readEmailRulesForOrg(agent.organizationId, { fresh: false }).catch(() => null);
  if (!rules) return draft.skip("The firewall did not report how this agent's mailbox may send, so the draft leaves it out. Check the email rules of an agent made from this template.");
  const own = rules.outbound.mailboxModes.find((m) => m.mailbox === mailbox)?.mode;
  if (own) add("email", `Send email in ${mailboxMode(rules, mailbox)} mode`, "email_set_agent_outbound", { mode: own }, "The mailbox's sending mode");
}

/**
 * What of a capture session's template is added to ControlClaw's own draft. Which steps and files
 * may be added is decided by `mergeCaptureSession` (packages/templates): by what a step touches on
 * the agent, never by how the session spelled it. Everything taken is text a coding agent wrote.
 * Each step that may be added is then tried on its own: one whose addition makes the whole no
 * longer pass ControlClaw's check is left out, and the others stay.
 */
function mergeSession(organizationId: string, draft: Draft, ours: { summary: TemplateSummary; files: BundleFile[] }, render: (steps: RawStep[]) => string, session: CaptureSessionPack): { steps: RawStep[]; files: BundleFile[]; about: NonNullable<CaptureDraft["fromSession"]>["steps"]; leftOut: string[] } {
  const none = (why: string) => ({ steps: [], files: [], about: [], leftOut: [why] });
  const raw = rawSteps(session.files.find((f) => f.path === "template.yaml")?.content ?? "");
  let theirs: TemplateSummary;
  try {
    theirs = templateSummary("", loadBundle(session.files.map((f) => ({ path: f.path, executable: f.executable, content: f.content })), { draft: true }));
  } catch (error) {
    if (!Array.isArray((error as { problems?: unknown }).problems)) throw error;
    return none("The session's template could not be read as a template, so none of its steps were added.");
  }
  if (!raw) return none("The session's template.yaml could not be read, so none of its steps were added.");
  const may = mergeCaptureSession(ours.summary, ours.files.map((f) => f.path), theirs, session.files.map((f) => f.path), shown);
  const leftOut = [...may.leftOut];
  const byPath = new Map(session.files.map((f) => [bundlePath(f.path), f]));
  let files: BundleFile[] = may.files.flatMap((path) => (byPath.has(path) ? [{ path, executable: byPath.get(path)!.executable, content: byPath.get(path)!.content }] : []));
  const whole = (steps: RawStep[], withFiles: BundleFile[]) => checkBundle(organizationId, [{ path: "template.yaml", executable: false, content: render([...draft.steps, ...steps]) }, ...draft.files.values(), ...withFiles], { draft: true });
  // The files by themselves first: a file no step of the draft names changes nothing, and must not break it.
  const alone = whole([], files);
  if (!alone.ok) {
    leftOut.push(`None of the session's files were added: with them the template does not pass ControlClaw's check (${clean(alone.problems.slice(0, 2).join("; ")).slice(0, 300)}).`);
    files = [];
  }
  const steps: RawStep[] = [];
  const about: NonNullable<CaptureDraft["fromSession"]>["steps"] = [];
  for (const id of may.steps.slice(0, 60)) {
    const step = raw.find((s) => s.id === id);
    const kind = theirs.steps.find((s) => s.id === id)?.kind;
    if (!step || !kind) continue;
    const tried = whole([...steps, step], files);
    if (!tried.ok) {
      leftOut.push(`The session's step "${shown(id)}" was not added: with it the template does not pass ControlClaw's check (${clean(tried.problems.slice(0, 2).join("; ")).slice(0, 300)}).`);
      continue;
    }
    steps.push(step);
    about.push({ step: id, kind, holds: session.held.find((h) => h.id === id)?.holds ?? null });
  }
  return { steps, files, about, leftOut: leftOut.slice(0, 80) };
}

/**
 * Makes the draft. Every step is built here, from three sources only:
 * - ControlClaw's own copy of the agent's template: its scripts, lines, settings steps, plugin and
 *   setting steps and to-do list, as they are, so nothing a template narrowed is lost and no script
 *   comes from the agent;
 * - the console's own data: the agent's rules and narrowed settings;
 * - what the agent reported, taken as a claim and checked piece by piece: the text of three
 *   instruction files and of the workspace's skills, which plugins are installed, and the values of
 *   a fixed list of OpenClaw settings that cannot widen anything.
 * Anything else the agent sent is named and not used.
 */
export async function buildDraft(agent: { id: string; name: string; organizationId: string; agentMcp: string | null }, metadata: VmConfigMetadata | null | undefined, observed: Observed, now = new Date(), session?: CaptureSessionPack): Promise<{ ok: true; draft: CaptureDraft } | { ok: false; problems: string[] }> {
  const draft = new Draft();
  const extra = Object.keys(observed).filter((key) => !["files", "plugins", "config", "schedules", "mcpServers", "leftOut"].includes(key));
  if (extra.length) draft.skip(`The agent also sent ${extra.map((key) => `"${shown(key)}"`).slice(0, 5).join(", ")}. A draft takes no steps, settings or to-do list from an agent, so it was not used.`);

  // What the agent sent, by path, once: a file that may be part of a draft and whose text passes.
  const sent = new Map<string, BundleFile>();
  for (const file of observed.files) {
    const may = agentFile(file.path);
    if ("why" in may) {
      draft.skip(`A file the agent sent, "${shown(file.path)}", was not used: ${may.why}.`);
      continue;
    }
    const path = may.path;
    const problem = textProblem({ path: `files/${path}`, executable: file.executable === true, content: file.content });
    if (problem) draft.skip(`${path} was left out: ${problem}.`);
    else if (!sent.has(path)) sent.set(path, { path, executable: file.executable === true, content: file.content });
  }

  // 1. The agent's own template, from ControlClaw's copy.
  const vars = { name: metadata?.displayName?.trim() || agent.name, note: metadata?.note ?? "", timeZone: metadata?.timeZone ?? "UTC" };
  const found = await baseOf(agent.organizationId, metadata);
  let base: CaptureDraft["base"] = null;
  let todo: ReturnType<typeof loadBundle>["todo"] = [];
  const haveSettings = new Set<string>();
  const configSteps = new Map<string, RawStep>();
  const pluginIds = new Set<string>();
  /** The skills the base template carries or switches: their folders hold ControlClaw's copy and nothing from the agent. */
  const baseSkills = new Set<string>();
  /** The jobs and the servers the base template has: ControlClaw's copy of each stays. */
  const baseJobs = new Set<string>();
  const baseServers = new Set<string>();
  const inBaseSkill = (workspacePath: string) => [...baseSkills].find((name) => workspacePath.startsWith(`skills/${name}/`) || `files/${workspacePath}`.startsWith(`${carriedSkillFolder(name)}/`)) ?? null;
  if (found && "missing" in found) draft.skip(`${found.missing} no longer exists. Its scripts, settings steps and to-do list are not in this draft.`);
  if (found && !("missing" in found)) {
    const loaded = loadBundle(found.files);
    const byPath = new Map(found.files.map((f) => [f.path, f]));
    todo = loaded.todo;
    base = { name: found.name, scripts: found.files.filter((f) => f.path.startsWith("scripts/")).map((f) => f.path).sort() };
    // Every file under scripts/ goes along: a script may use another. ControlClaw's copy, byte for byte.
    for (const file of found.files) if (file.path.startsWith("scripts/")) draft.put(file);
    // The steps of the bundles the template uses are not copied: their files are under bundles/<name>/,
    // and a draft is one template. What they left on the agent is read from the agent like the rest.
    const usedBundles = usedBundleNames(found.files);
    const ownSteps = loaded.steps.filter((step) => !usedBundles.some((name) => step.id.startsWith(`${name}/`)));
    if (usedBundles.length) draft.skip(`${found.name} uses ${usedBundles.length === 1 ? "the bundle" : "the bundles"} ${usedBundles.join(", ")}. Their steps are not copied into this draft, and neither are their scripts and settings steps. What they set up is read from the agent like the rest. To use ${usedBundles.length === 1 ? "the bundle itself" : "the bundles themselves"}, add uses: [${usedBundles.map((name) => `bundles/${name}`).join(", ")}] to template.yaml.`);
    for (const step of ownSteps) if (step.kind === "openclaw.skill") baseSkills.add(step.spec.name);
    for (const step of ownSteps) {
      const common = { id: draft.keepId(step.id), ...(step.title ? { title: step.title } : {}), ...(step.optional ? { optional: true } : {}), ...(step.needs.length ? { needs: step.needs } : {}), ...(step.restart ? { restart: step.restart } : {}) };
      if (step.kind === "run") draft.steps.push({ ...common, run: { apply: bundlePath(step.spec.apply), verify: bundlePath(step.spec.verify), ...(step.spec.timeout !== 300 ? { timeout: step.spec.timeout } : {}) } });
      else if (step.kind === "line") draft.steps.push({ ...common, line: step.spec });
      else if (step.kind === "controlclaw.setting") {
        // Kept exactly as the template has it, whether or not it holds on this agent now: a copy is never wider than its base.
        draft.steps.push({ ...common, "controlclaw.setting": { tool: step.spec.tool, values: step.spec.values } });
        haveSettings.add(`${step.spec.tool}:${valuesHash(step.spec.values)}`);
      } else if (step.kind === "openclaw.plugin") {
        draft.steps.push({ ...common, "openclaw.plugin": step.spec });
        pluginIds.add(step.spec.id ?? "");
        if (step.spec.package) pluginIds.add(step.spec.package.replace(/^(npm|clawhub):/, "").replace(/^@[^/]+\//, "").replace(/@[^@]*$/, ""));
      } else if (step.kind === "openclaw.schedule") {
        const { name, cron, every, timeZone, message, deliver, enabled } = step.spec;
        draft.steps.push({ ...common, "openclaw.schedule": { name, ...(cron ? { cron } : {}), ...(every ? { every } : {}), ...(timeZone ? { timeZone } : {}), message, ...(deliver === "none" ? { deliver } : {}), ...(enabled ? {} : { enabled }) } });
        baseJobs.add(scheduleKey(name));
      } else if (step.kind === "openclaw.mcp") {
        const { enabled, ...rest } = step.spec;
        draft.steps.push({ ...common, "openclaw.mcp": { ...rest, ...(enabled ? {} : { enabled }) } });
        baseServers.add(step.spec.name);
      } else if (step.kind === "openclaw.config") {
        const kept: RawStep = { ...common, "openclaw.config": { path: step.spec.path, value: step.spec.value } };
        draft.steps.push(kept);
        configSteps.set(step.spec.path, kept);
      } else if (step.kind === "openclaw.skill") {
        // A skill of the template: the step and every file of the skill, from ControlClaw's copy.
        const from = step.spec.from ? bundlePath(step.spec.from) : null;
        if (from) for (const file of found.files) if (file.path.startsWith(`${from}/`)) draft.put(file);
        draft.steps.push({ ...common, "openclaw.skill": { name: step.spec.name, ...(from ? { from } : {}), ...(step.spec.enabled === false ? { enabled: false } : {}) } });
      } else if (step.kind === "openclaw.notes") {
        // A set of notes of the template: the step and every file of the set, from ControlClaw's copy.
        const from = step.spec.from ? bundlePath(step.spec.from) : null;
        if (from) for (const file of found.files) if (file.path.startsWith(`${from}/`)) draft.put(file);
        draft.steps.push({ ...common, "openclaw.notes": { set: step.spec.set, ...(from ? { from } : {}) } });
      } else if (step.kind === "file") {
        const original = byPath.get(bundlePath(step.spec.from));
        const theirs = sent.get(step.spec.path);
        sent.delete(step.spec.path);
        const expected = original ? (step.spec.fill ? fillVars(original.content, vars) : original.content) : null;
        if (theirs && theirs.content !== expected && inBaseSkill(step.spec.path)) {
          // A file of a skill the template carries: ControlClaw's copy stays, whatever the agent has there.
          draft.skip(`${step.spec.path} was changed on the agent and is not in the draft. It belongs to the skill ${inBaseSkill(step.spec.path)}, which the draft copies from ${found.name} as ControlClaw has it.`);
          if (original) {
            draft.put(original);
            draft.steps.push({ ...common, file: { path: step.spec.path, from: original.path, ...(step.spec.ifMissing ? { ifMissing: true } : {}), ...(step.spec.fill ? { fill: true } : {}), ...(step.spec.mode ? { mode: step.spec.mode } : {}) } });
          }
        } else if (theirs && theirs.content !== expected) {
          // Changed on the agent: the agent's text, and no filling in, since it is already someone's.
          const from = `files/${step.spec.path}`;
          draft.put({ path: from, executable: theirs.executable, content: theirs.content });
          draft.fromAgent.push(from);
          draft.steps.push({ ...common, file: { path: step.spec.path, from, ...(step.spec.ifMissing ? { ifMissing: true } : {}), ...(step.spec.mode ? { mode: step.spec.mode } : {}) } });
          if (step.spec.fill) draft.skip(`${step.spec.path} was changed on the agent, so the draft has the agent's text, not the template's. It may name this agent or its person. Read it, and put {{name}} or {{note}} back where a new agent should have its own.`);
        } else if (original) {
          // As the template wrote it: the template's own text, with its places for a name and a note still open.
          draft.put(original);
          draft.steps.push({ ...common, file: { path: step.spec.path, from: original.path, ...(step.spec.ifMissing ? { ifMissing: true } : {}), ...(step.spec.fill ? { fill: true } : {}), ...(step.spec.mode ? { mode: step.spec.mode } : {}) } });
        }
      }
    }
  }

  // 2. What the agent has beyond its template: its instruction files and the workspace's skills.
  const room = BUNDLE_LIMITS.totalBytes - 24 * 1024;
  const ownedSkills = new Set<string>();
  for (const file of sent.values()) {
    const from = `files/${file.path}`;
    const size = Buffer.byteLength(file.content, "utf8");
    const owned = inBaseSkill(file.path);
    if (owned || draft.files.has(from)) {
      // Never into a folder a skill of the template owns, and never over a file the draft already has.
      if (owned && !ownedSkills.has(owned)) draft.skip(`The agent's files under skills/${owned} were left out. ${found && !("missing" in found) ? found.name : "the template"} has a skill of that name, and the draft uses ControlClaw's copy of it.`);
      else if (!owned) draft.skip(`${file.path} was left out: the draft already has a file there from the template.`);
      if (owned) ownedSkills.add(owned);
    } else if (draft.files.size >= BUNDLE_LIMITS.files - 1) draft.skip(`${file.path} was left out: a template has at most ${BUNDLE_LIMITS.files} files.`);
    else if (draft.bytes + size > room) draft.skip(`${file.path} was left out: the template would be larger than ${BUNDLE_LIMITS.totalBytes / 1024} KB.`);
    else {
      draft.put({ path: from, executable: file.executable, content: file.content });
      draft.fromAgent.push(from);
      const skill = file.path.startsWith("skills/") ? file.path.split("/") : null;
      const title = skill ? (skill.slice(2).join("/") === "SKILL.md" ? `Add the skill ${skill[1]}` : `Skill ${skill[1]}: ${skill.slice(2).join("/")}`) : `Write ${file.path}`;
      draft.steps.push({ id: draft.id(skill ? `skill-${skill[1]}-${skill.slice(2).join("-").replace(/\.[^.]+$/, "")}` : file.path.replace(/\.md$/i, "")), title: title.slice(0, 80), file: { path: file.path, from, ...(skill ? {} : { ifMissing: true }) } });
    }
  }

  // 3. Plugins. Which are installed is the agent's word, and a package is code: none becomes a step.
  // The plugins ControlClaw supports are the ones it installs itself through its own settings
  // (CONTROLCLAW_PLUGINS); any other is named to the person, in full, to add by hand.
  for (const plugin of observed.plugins) {
    const id = clean(plugin.id).trim();
    const spec = clean(plugin.package).trim();
    if (!id || (CONTROLCLAW_PLUGINS as readonly string[]).includes(id) || pluginIds.has(id)) continue;
    pluginIds.add(id);
    if (draft.agentPlugins.length < 40) draft.agentPlugins.push({ id, package: spec });
    else draft.skip("The agent named more than 40 plugins. Only the first 40 are listed.");
  }

  // 4. OpenClaw settings: only the paths on the list, each with a value of the shape that path takes.
  // A path the template sets keeps the template's value: a copy is never wider than its base. The
  // one exception narrows: what the agent also denies is added to the template's list.
  const baseConfig = new Set(configSteps.keys());
  for (const seen of observed.config) {
    // heartbeat_respond in tools.deny is ControlClaw's own: the Ansible role adds it to an agent whose
    // heartbeat cannot accept the tool (not on Codex) and removes it from one that can. A template
    // that carried it would take it to an agent on another model.
    const hasHeartbeatDeny = seen.path === "tools.deny" && Array.isArray(seen.value) && seen.value.includes(HEARTBEAT_TOOL);
    const entry = hasHeartbeatDeny ? { ...seen, value: (seen.value as unknown[]).filter((tool) => tool !== HEARTBEAT_TOOL) } : seen;
    if (hasHeartbeatDeny && (entry.value as unknown[]).length === 0) {
      // Nothing of the agent's own is left. Still say what it no longer denies of the template's.
      const baseStep = configSteps.get(entry.path)?.["openclaw.config"] as { value: unknown } | undefined;
      const dropped = baseConfig.has(entry.path) && Array.isArray(baseStep?.value) ? baseStep.value.filter((tool) => tool !== HEARTBEAT_TOOL) : [];
      if (dropped.length) draft.skip(`The agent no longer denies ${dropped.join(", ")} (tools.deny). The draft keeps what ${base?.name ?? "the template"} denies.`);
      continue;
    }
    const check = (CONFIG_VALUES as Record<string, ((value: unknown) => boolean) | undefined>)[entry.path];
    if (!check) draft.skip(`An OpenClaw setting the agent named, "${shown(entry.path)}", was not used: a draft takes only ${CAPTURE_CONFIG_PATHS.join(", ")}.`);
    else if (!check(entry.value)) draft.skip(`The OpenClaw setting ${entry.path} was not used: its value is not one that setting takes.`);
    else if (baseConfig.has(entry.path)) {
      const step = configSteps.get(entry.path) as RawStep;
      const ours = (step["openclaw.config"] as { value: unknown }).value;
      if (sameJson(ours, entry.value)) continue;
      if (entry.path === "tools.deny" && Array.isArray(ours)) {
        const theirs = entry.value as string[];
        const added = theirs.filter((tool) => !ours.includes(tool));
        const dropped = ours.filter((tool) => tool !== HEARTBEAT_TOOL && !theirs.includes(tool));
        if (added.length) {
          step["openclaw.config"] = { path: entry.path, value: [...ours, ...added] };
          draft.agentSettings.push({ path: entry.path, value: `also denies ${added.join(", ")}` });
        }
        if (dropped.length) draft.skip(`The agent no longer denies ${dropped.join(", ")} (tools.deny). The draft keeps what ${base?.name ?? "the template"} denies.`);
      } else draft.skip(`The agent has ${entry.path} set to ${valueText(entry.value)}. The draft keeps the value ${base?.name ?? "the template"} sets, ${valueText(ours)}.`);
    } else if (configSteps.has(entry.path)) continue;
    else {
      const made: RawStep = { id: draft.id(entry.path.split(".").slice(-2).join("-")), title: `Set ${entry.path}`, "openclaw.config": { path: entry.path, value: entry.value } };
      draft.steps.push(made);
      configSteps.set(entry.path, made);
      draft.agentSettings.push({ path: entry.path, value: valueText(entry.value) });
    }
  }

  // 5. Scheduled jobs and MCP servers the agent has beyond its template.
  scheduleSteps(observed, draft, baseJobs, base?.name ?? null);
  mcpSteps(observed, draft, baseServers, base?.name ?? null);

  // 6. The agent's own ControlClaw settings, from the console's data.
  await liveSettings(agent, draft, haveSettings);

  const name = vars.name;
  const todoAll = [...todo, ...draft.todo.filter((item) => !todo.some((have) => have.id === item.id || (have.secret && have.secret === item.secret)))];
  const render = (steps: RawStep[]) => renderTemplate({ name: slug(name), description: `Made from ${shown(name)} on ${now.toISOString().slice(0, 10)}.`, todo: todoAll, steps });
  // The whole of it, by the check every saved template passes. A draft that fails is not kept at all.
  // As a draft: an MCP server may still have a part for the person to write, which Save refuses.
  let files: BundleFile[] = [{ path: "template.yaml", executable: false, content: render(draft.steps) }, ...draft.files.values()];
  const checked = checkBundle(agent.organizationId, files, { draft: true });
  if (!checked.ok) return { ok: false, problems: checked.problems.slice(0, 12).map((p) => p.slice(0, 300)) };
  // 7. What a capture session wrote, after everything of ControlClaw's own. Only if the whole still
  // passes: otherwise the draft is ControlClaw's alone, and it says why the session's part is not in it.
  let fromSession: CaptureDraft["fromSession"];
  if (session) {
    const merged = mergeSession(agent.organizationId, draft, { summary: checked.summary, files }, render, session);
    // Each step was tried as it was added, so the whole passes; a draft is never kept that does not.
    const withSession: BundleFile[] = [{ path: "template.yaml", executable: false, content: render([...draft.steps, ...merged.steps]) }, ...draft.files.values(), ...merged.files];
    const whole = merged.steps.length || merged.files.length ? checkBundle(agent.organizationId, withSession, { draft: true }) : null;
    if (whole?.ok) {
      files = withSession;
      fromSession = { files: merged.files.map((f) => f.path).sort(), steps: merged.about, leftOut: merged.leftOut };
    } else fromSession = { files: [], steps: [], leftOut: [...merged.leftOut, ...(whole ? [] : ["The session wrote nothing that could be added."])] };
  }
  return { ok: true, draft: { name: `${shown(name)} setup`.slice(0, 60), files, leftOut: draft.leftOut, agentSays: observed.leftOut.map((line) => clean(line).trim()).filter(Boolean), fromAgent: draft.fromAgent.sort(), agentPlugins: draft.agentPlugins, agentSettings: draft.agentSettings, ...(draft.agentSteps.length ? { agentSteps: draft.agentSteps } : {}), ...(fromSession ? { fromSession } : {}), base } };
}

/**
 * The agent's answer. Taken only for the capture that is waiting. What it carries is a claim; the
 * draft is made from it here (`buildDraft`).
 */
export async function recordCapture(vmRow: { id: string; name: string; organizationId: string; role: string; agentMcp?: string | null }, body: CaptureBody, now = new Date()): Promise<"ok" | "ignored"> {
  if (vmRow.role !== "openclaw") return "ignored";
  const [config] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, vmRow.id)).limit(1);
  const waiting = captureToHandOut(config?.metadata, now);
  if (!waiting || waiting.id !== body.id) return "ignored";
  const asked = config!.metadata!.templateCapture!;
  const mine = and(eq(vmConfig.vmId, vmRow.id), sql`${vmConfig.metadata}->'templateCapture'->>'id' = ${asked.id}`, sql`${vmConfig.metadata}->'templateCapture'->>'state' = 'asked'`);
  const fail = (problems: string[]) => db.update(vmConfig).set({ metadata: merged({ templateCapture: { id: asked.id, at: asked.at, byUserId: asked.byUserId, state: "failed", ...(problems.length ? { problems } : {}) } }) }).where(mine);
  if (body.failed || !body.observed) {
    await fail([]);
    return "ok";
  }
  const built = await buildDraft({ id: vmRow.id, name: vmRow.name, organizationId: vmRow.organizationId, agentMcp: vmRow.agentMcp ?? null }, config?.metadata, body.observed, now, asked.session);
  if (!built.ok) {
    await fail(built.problems);
    return "ok";
  }
  const stored = await db
    .update(vmConfig)
    // The session's pack is not kept beside the draft it is now part of.
    .set({ metadata: merged({ templateCapture: { id: asked.id, byUserId: asked.byUserId, state: "ready", at: now.toISOString(), draft: built.draft } }) })
    .where(mine)
    .returning({ id: vmConfig.id });
  // Cancelled while the draft was being made: there is no draft, and nothing to say on Activity.
  if (!stored.length) return "ignored";
  await emit({ type: "template.captured", organizationId: vmRow.organizationId, actorUserId: asked.byUserId, payload: { vmId: vmRow.id, name: vmRow.name, files: built.draft.files.length } });
  return "ok";
}

/** The draft for the editor, for an owner or admin; null when there is none (any more). */
export async function captureDraft(actor: Actor, vmId: string): Promise<({ id: string; agent: string } & CaptureDraft) | null> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const agent = await agentOf(actor.organizationId, vmId);
  const capture = current(agent.metadata);
  if (capture?.state !== "ready" || !capture.draft) return null;
  return { id: capture.id, agent: agent.metadata.displayName?.trim() || agent.vm.name, ...capture.draft };
}

/**
 * After a draft was saved as a template: that draft is not kept a second time. Only that one: a
 * newer request on the same agent, by someone else, is left alone.
 */
export async function clearCaptureDraft(organizationId: string, vmId: string, captureId: string): Promise<void> {
  await db
    .update(vmConfig)
    .set({ metadata: merged({}, ["templateCapture"]) })
    .where(
      and(
        eq(vmConfig.vmId, vmId),
        sql`${vmConfig.vmId} in (select id from vm where organization_id = ${organizationId})`,
        sql`${vmConfig.metadata}->'templateCapture'->>'id' = ${captureId}`,
        sql`${vmConfig.metadata}->'templateCapture'->>'state' = 'ready'`,
      ),
    );
}

/** A draft a firewall sent was read and not taken. The words are for the person who pressed Send. */
export class CaptureRefused extends Error {
  /** Another draft is in the way: the firewall may send again with `replace`, when its person says so. */
  constructor(message: string, readonly replace = false) {
    super(message);
  }
}

/**
 * Takes the template a capture session wrote, from the organization's firewall, or refuses it.
 * `box` is the firewall the request's token belongs to: its organization is the only one this
 * function ever writes for. Nothing becomes a template here. The pack is kept with the agent while
 * the agent is asked for its facts, exactly as Save as template asks; the draft is then
 * ControlClaw's own (`buildDraft`) with the session's steps and files added after it, kept for an
 * hour for an owner or admin to open in the editor.
 *
 * Checked before anything is stored: the session is a capture of this organization, started
 * through this firewall, on the agent the body names, and it has ended; the agent can be asked;
 * and the pack is a template by the loader's rules (paths, sizes, text only, the schema, the
 * search for secrets in every line).
 */
export async function ingestCaptureSession(box: { id: string; organizationId: string; role: string }, body: CaptureSessionBody, now = new Date()): Promise<{ ok: true }> {
  if (box.role !== "mitm") throw new ORPCError("FORBIDDEN");
  const [session] = await db
    .select({ id: doctorSession.id, state: doctorSession.state, vmId: doctorSession.vmId, createdAt: doctorSession.createdAt, createdBy: doctorSession.createdBy })
    .from(doctorSession)
    .where(and(eq(doctorSession.id, body.sessionId), eq(doctorSession.organizationId, box.organizationId), eq(doctorSession.firewallVmId, box.id), eq(doctorSession.kind, "template-capture")))
    .limit(1);
  if (!session || session.vmId !== body.vmId) throw new CaptureRefused("ControlClaw has no capture session with this id.");
  if (session.state !== "ended" && session.state !== "failed") throw new CaptureRefused("The session has not ended yet. Stop it first.");
  if (now.getTime() - session.createdAt.getTime() > 8 * 24 * 3600_000) throw new CaptureRefused("This session is too old to make a draft from.");
  const [agent] = await db.select().from(vm).where(and(eq(vm.id, body.vmId), eq(vm.organizationId, box.organizationId), eq(vm.role, "openclaw"))).limit(1);
  if (!agent) throw new CaptureRefused("The agent this session read is no longer there.");
  // The draft is made from the agent's own facts too, so the agent has to be there to give them.
  if (agent.status !== "running") throw new CaptureRefused("The agent has to be running. ControlClaw asks it for its setup to make the draft.");
  if (!agent.software?.features?.includes(CAPTURE_FEATURE)) throw new CaptureRefused("Update this agent first: its software doesn't support Save as template yet.");
  const files = body.pack.files.map((f) => ({ path: f.path, executable: f.executable, content: f.content }));
  let summary: TemplateSummary;
  try {
    summary = templateSummary("", loadBundle(files, { draft: true }));
  } catch (error) {
    const problems = (error as { problems?: unknown }).problems;
    if (!Array.isArray(problems)) throw error;
    throw new CaptureRefused(`The session's template is not one ControlClaw can keep: ${clean(problems.slice(0, 3).join("; ")).slice(0, 240)}`);
  }
  // What the agent remembers and its logins. The agent and the firewall refuse these too; the
  // agent's check ran on the box the model had root on, so it is not taken on its word.
  const personal = files.find((f) => capturePrivatePath(f.path))?.path ?? summary.steps.find((s) => s.writes && capturePrivatePath(s.writes.path))?.writes?.path;
  if (personal) throw new CaptureRefused(`The session's template holds or writes ${shown(personal)}. A template never holds what the agent remembers, what it knows about its person, conversations or logins.`);
  // As often as a person may ask an agent for its setup, and no more: every draft costs the agent a dozen commands.
  const [config] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, agent.id)).limit(1);
  const starts = config?.metadata?.templateCaptureStarts;
  const inHour = starts && minutesSince(starts.since, now) < 60 ? starts : null;
  if (inHour && inHour.count >= CAPTURES_PER_HOUR) throw new CaptureRefused(`An agent can be asked for its setup ${CAPTURES_PER_HOUR} times an hour. Send the draft again later.`);
  // A draft somebody may have open, or one being made: never put aside without being told to.
  const have = current(config?.metadata, now);
  if ((have?.state === "ready" || have?.state === "asked") && !body.replace) throw new CaptureRefused(have.state === "ready" ? "A draft of this agent is waiting in ControlClaw, and somebody may have it open. Replace it only if you mean to." : "ControlClaw is making a draft of this agent just now. Replace it only if you mean to.", true);
  const [sender] = await db.select({ userId: member.userId }).from(member).where(and(eq(member.userId, body.sentBy), eq(member.organizationId, box.organizationId))).limit(1);
  await db.insert(vmConfig).values({ id: cuid(), vmId: agent.id, metadata: {} }).onConflictDoNothing();
  // In place of whatever was waiting for this agent: the person pressed Send for this one.
  const pack: CaptureSessionPack = { id: session.id, files, held: body.pack.held.map((h) => ({ id: h.id, holds: h.holds })) };
  await db
    .update(vmConfig)
    .set({ metadata: merged({ templateCapture: { id: cuid(), at: now.toISOString(), byUserId: sender?.userId ?? session.createdBy, state: "asked", session: pack }, templateCaptureStarts: { since: inHour?.since ?? now.toISOString(), count: (inHour?.count ?? 0) + 1, last: now.toISOString() } }) })
    .where(eq(vmConfig.vmId, agent.id));
  await pokeAgent(agent);
  return { ok: true };
}
