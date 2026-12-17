import { CAPTURE_CONFIG_PATHS, ORG_TEMPLATE_ID, bundlePath, isOrgTemplateId } from "@controlclaw/templates/ids";
import index from "@/lib/templates/system.generated.json";

/**
 * The templates an agent can be created from (docs/plans/agent-templates.md, "System templates").
 * Client-safe. What each template does is in `packages/templates/system/<id>/`; the steps the
 * console shows come from the index generated from those files.
 */

/** In the order the console offers them. */
export const CREATE_TEMPLATE_IDS = ["personal-assistant", "software-factory", "chief-of-staff", "support", "blank"] as const;
/** For tests and dev pairs. Never offered, and refused, in production. */
export const DEV_TEMPLATE_IDS = ["example", "example-failing"] as const;
export const TEMPLATE_IDS = [...CREATE_TEMPLATE_IDS, ...DEV_TEMPLATE_IDS] as const;
export type TemplateId = (typeof TEMPLATE_IDS)[number];

export const TEMPLATE_NAMES: Record<string, { name: string; sub: string }> = {
  "personal-assistant": { name: "Personal assistant", sub: "One person’s general helper" },
  "software-factory": { name: "Software factory", sub: "Takes tickets, opens pull requests" },
  "chief-of-staff": { name: "Chief of staff", sub: "A work routine for one person" },
  support: { name: "Support agent", sub: "Answers customers" },
  blank: { name: "Blank", sub: "Start from scratch" },
  example: { name: "Example (dev)", sub: "For testing templates" },
  "example-failing": { name: "Example with a failing step (dev)", sub: "For testing templates" },
  // Ids stored on agents made before the list changed. Not offered any more.
  ops: { name: "Ops runner", sub: "An earlier template" },
  research: { name: "Research scout", sub: "An earlier template" },
};

export function templateName(id: string | null | undefined): string | null {
  if (isOrgTemplateId(id)) return "one of your organization’s templates";
  return id ? (TEMPLATE_NAMES[id]?.name ?? id) : null;
}

// A template an organization keeps (`org_template`): one definition, shared with the agent.
export { ORG_TEMPLATE_ID, isOrgTemplateId };

export function devTemplatesAllowed(): boolean {
  return process.env.NODE_ENV !== "production";
}

export function isDevTemplate(id: string): boolean {
  return (DEV_TEMPLATE_IDS as readonly string[]).includes(id);
}

export type SystemTemplateStep = {
  id: string;
  kind: string;
  title: string | null;
  optional?: boolean;
  needs: string[];
  /** The bundle the step comes from, when the template uses one. */
  bundle?: string;
  setting?: { tool: string; values: Record<string, unknown> };
  /** A file step that writes only when the file is not there: a file the agent edits afterwards. */
  ifMissing?: boolean;
  /** The scripts of a `run` step, as paths in the template. */
  run?: { apply: string; verify: string };
  /** An `openclaw.plugin` step: the plugin, the package it installs when it names one, and the settings it gives the plugin. */
  plugin?: { id: string; package: string | null; config?: Record<string, unknown> };
  /** An `openclaw.config` step: the path and the value it sets. */
  config?: { path: string; value: unknown };
  /** A `file` or `line` step: the file in the workspace it writes; the template's file it comes from, or the pattern and the line. */
  writes?: { path: string; from: string | null; match?: string; line?: string };
  /** An `openclaw.skill` step: the skill, the template's folder it comes from, and the files in it that can be run. */
  skill?: { name: string; from: string | null; enabled: boolean; hash?: string | null; files?: string[]; scripts: string[] };
  /** An `openclaw.notes` step: the set of shared notes, the template's folder it comes from, its hash and its files. Markdown only. */
  notes?: { set: string; from: string | null; hash?: string | null; files?: string[] };
  /** An `openclaw.schedule` step: the job, when it runs, and the whole of what the agent is asked each time. */
  schedule?: { name: string; cron: string | null; every: string | null; timeZone: string | null; message: string; deliver: string; enabled: boolean };
  /** An `openclaw.mcp` step in full: a command started on the agent, or an address it takes tools from. */
  mcp?: { name: string; url: string | null; transport: string | null; headers: Record<string, string>; command: string | null; args: string[]; env: Record<string, string>; tools: { include?: string[]; exclude?: string[] } | null; enabled: boolean; /** The organization's own server of that name, from Integrations: the firewall gives it. */ managed?: boolean };
};
/**
 * What an agent's software reports when its runner knows the `openclaw.schedule` and `openclaw.mcp`
 * steps. One of the organization's templates with such a step is handed only to an agent that says
 * so: an older runner refuses the whole template as one it cannot read. A system template travels
 * with the runner in the same release and needs no such check.
 */
export const STEPS2_FEATURE = "templates_steps2";
const STEPS2_KINDS = ["openclaw.schedule", "openclaw.mcp"];
export function needsSteps2(template: { steps: Array<{ kind: string }> } | null | undefined): boolean {
  return !!template?.steps.some((step) => STEPS2_KINDS.includes(step.kind));
}
/**
 * An agent whose runner takes a template that carries bundles (`bundles/<name>/`), and that applies
 * a bundle beside its template without making it its template.
 */
export const BUNDLES_FEATURE = "templates_bundles";
export function usesBundles(template: { steps: Array<{ bundle?: string }> } | null | undefined): boolean {
  return !!template?.steps.some((step) => !!step.bundle);
}

/** A to-do item of a template, as the template file has it. `go` is one of a fixed list of console pages. */
export type SystemTemplateTodo = { id: string; title: string; why: string; go: string; secret: string | null; optional: boolean };
export type SystemTemplate = { id: string; description: string | null; hash: string; todo?: SystemTemplateTodo[]; steps: SystemTemplateStep[]; /** The name in its `template.yaml`: what a bundle is used by, and what its versions share. */ name?: string };

/**
 * The console page for each destination a to-do item can name. The template gives only the name;
 * the link is made here, so a template cannot send anyone anywhere else.
 */
const TODO_PAGES: Record<string, (vmId: string) => string> = {
  "connect-channel": (vmId) => `/dashboard/agents/${vmId}/channels`,
  "connect-google": () => "/dashboard/integrations/google",
  "turn-on-meetings": (vmId) => `/dashboard/agents/${vmId}/meetings`,
  "meet-sign-in": (vmId) => `/dashboard/agents/${vmId}/meetings`,
  "add-secret": () => "/settings/secrets",
  "add-mailbox": () => "/dashboard/integrations/agentmail",
  "phone-number": () => "/dashboard/integrations/phone",
  "company-domain-rule": () => "/dashboard/internet",
  "email-rules": () => "/dashboard/security?type=email#email",
  files: (vmId) => `/dashboard/agents/${vmId}/files`,
  "connect-app": () => "/dashboard/integrations",
};

export function todoHref(go: string, vmId: string): string | null {
  return TODO_PAGES[go]?.(vmId) ?? null;
}

/** The destinations whose state the console knows, so the item ticks itself off. */
export const TODO_CHECKED = ["connect-channel", "connect-google", "turn-on-meetings", "add-mailbox"] as const;

const TEMPLATES = (index as { templates: SystemTemplate[] }).templates;

/** A template this release ships, or null: an id with no folder yet runs nothing on the agent. */
export function systemTemplate(id: string | null | undefined): SystemTemplate | null {
  return TEMPLATES.find((t) => t.id === id) ?? null;
}

/**
 * An organization's template as an agent was given it: kept with the agent
 * (`vm_config.metadata.templateSnapshots`), so the agent's card and its settings steps go by what
 * was confirmed for it, also after the template is renamed or deleted.
 */
export type TemplateSnapshot = { name: string; hash: string; template: SystemTemplate; /** Every file under `scripts/`, named by a step or not. */ scriptFiles?: string[]; /** A bundle: applied beside an agent's template, never as its template. */ kind?: "bundle" };

/**
 * What a person has to be shown before one of the organization's templates is used on an agent:
 * everything in it that runs code there or writes a file there. The owner's Confirm is the gate,
 * so this list has to be complete.
 */
export type OrgTemplateRuns = {
  /** Names these exact files. */
  hash: string;
  /** `run` steps, with their scripts' paths in the template. */
  scripts: Array<{ step: string; title: string; apply: string; verify: string }>;
  /** Files under `scripts/` that no step names: a script may use them. */
  otherScripts: string[];
  /** `openclaw.plugin` steps that install a package: code that then runs inside OpenClaw. */
  installs: Array<{ step: string; title: string; package: string }>;
  /**
   * Every OpenClaw setting the template sets, and every plugin's settings, with the value in full
   * (as JSON). `runsCode`: a setting in a part of OpenClaw's config that can start a program (an
   * MCP server, a hook, a plugin's own settings) or change where it sends its requests.
   */
  settings: Array<{ step: string; title: string; path: string; value: string; runsCode: boolean }>;
  /** `file` and `line` steps: the file each writes in the agent's workspace, and for a `line` step its pattern and the line. */
  writes: Array<{ step: string; title: string; path: string; from: string | null; match?: string; line?: string; /** The skill in the workspace this file is part of (`skills/<name>/…`): the agent follows it, and its instructions can tell the agent to run any file of it. */ skill?: string }>;
  /**
   * `openclaw.skill` steps that carry their skill: instructions the agent then follows. Every file
   * of the skill is listed, as a path in the template, with what it is: all of them are installed,
   * and the instructions can tell the agent to run any of them, marked as runnable or not.
   */
  skills: Array<{ step: string; title: string; name: string; files: Array<{ path: string; is: "instructions" | "runnable" | "file" }> }>;
  /**
   * `openclaw.schedule` steps: what the agent is asked, and when, with nobody asking it. `when` is
   * the time in words; `timeZone` is null when the job runs in the agent's own zone.
   */
  schedules?: Array<{ step: string; title: string; name: string; when: string; /** A cron time with no zone of its own: it runs in the zone the agent was created in. */ agentZone?: true; timeZone: string | null; message: string; deliver: "announce" | "none"; enabled: boolean }>;
  /**
   * `openclaw.mcp` steps, in full. `runs`: the whole command line of a server OpenClaw starts on the
   * agent, as the agent's user. `url`: the address of one the agent sends requests to and takes
   * tools from. `values`: its `env` entries or its headers, as written.
   */
  mcpServers?: Array<{ step: string; title: string; name: string; runs: string | null; url: string | null; transport: string | null; values: Array<{ name: string; value: string }>; tools: string | null; needs: string[]; enabled: boolean; managed?: boolean }>;
};

/** `0 8 * * *` as "every day at 08:00" where that is all it says; otherwise the fields as written. */
export function scheduleWhen(schedule: { cron: string | null; every: string | null }): string {
  if (schedule.every) return `every ${schedule.every.replace(/^(\d+)m$/, "$1 minutes").replace(/^(\d+)h$/, "$1 hours").replace(/^(\d+)d$/, "$1 days").replace(/^1 (minute|hour|day)s$/, "$1")}`;
  const daily = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(schedule.cron ?? "");
  if (daily) return `every day at ${daily[2]!.padStart(2, "0")}:${daily[1]!.padStart(2, "0")}`;
  return `at the cron time ${schedule.cron}`;
}
/** A command line as a person would type it: an argument with a space or a quote is quoted. */
export const commandLine = (command: string, args: string[]) => [command, ...args].map((part) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(part) ? part : `'${part.replaceAll("'", "'\\''")}'`)).join(" ");

/**
 * Whether a setting counts as one that can start a program or redirect what the agent sends. Every
 * setting does, unless its path is on the short list of settings known to do neither (how the agent
 * thinks and answers, its time limit, the tools it is denied) and its value is plain: text, a number,
 * yes or no, or a list of those. OpenClaw's config has MCP servers, hooks, plugins, model providers,
 * sandboxes and more, set by a path or by an object on a parent path, and new keys with each
 * release: a list of the dangerous ones would always be short of one.
 */
const plain = (value: unknown) => ["string", "number", "boolean"].includes(typeof value);
export function configRunsCode(path: string, value: unknown): boolean {
  if (!(CAPTURE_CONFIG_PATHS as readonly string[]).includes(path)) return true;
  return !(plain(value) || (Array.isArray(value) && value.every(plain)));
}
/** The workspace skill a written file is part of, by its path. */
const workspaceSkill = (path: string) => /^(?:\.\/)*skills\/([^/]+)\/./.exec(path)?.[1] ?? null;
const jsonText = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value, null, 2)) ?? "";

export function templateRuns(snapshot: Pick<TemplateSnapshot, "hash" | "template" | "scriptFiles">): OrgTemplateRuns {
  // A step of a bundle the template uses says so, wherever it is listed.
  const steps = snapshot.template.steps.map((s) => (s.bundle ? { ...s, title: `${s.title ?? s.id} · from the bundle ${s.bundle}` } : s));
  const scripts = steps.flatMap((s) => (s.run ? [{ step: s.id, title: s.title ?? s.id, apply: bundlePath(s.run.apply), verify: bundlePath(s.run.verify) }] : []));
  const named = new Set(scripts.flatMap((s) => [s.apply, s.verify]));
  const schedules = steps.flatMap((s) => (s.schedule ? [{ step: s.id, title: s.title ?? s.id, name: s.schedule.name, when: scheduleWhen(s.schedule), ...(s.schedule.cron && !s.schedule.timeZone ? { agentZone: true as const } : {}), timeZone: s.schedule.cron ? s.schedule.timeZone : null, message: s.schedule.message, deliver: s.schedule.deliver === "none" ? ("none" as const) : ("announce" as const), enabled: s.schedule.enabled }] : []));
  const mcpServers = steps.flatMap((s) => {
      const m = s.mcp;
      if (!m) return [];
      const tools = [m.tools?.include?.length ? `only ${m.tools.include.join(", ")}` : null, m.tools?.exclude?.length ? `not ${m.tools.exclude.join(", ")}` : null].filter(Boolean).join("; ");
      return [{ step: s.id, title: s.title ?? s.id, name: m.name, runs: m.command ? commandLine(m.command, m.args) : null, url: m.url, transport: m.url ? m.transport : null, values: Object.entries(m.command ? m.env : m.headers).map(([name, value]) => ({ name, value })), tools: tools || null, needs: s.needs, enabled: m.enabled, ...(m.managed ? { managed: true } : {}) }];
    });
  return {
    hash: snapshot.hash,
    scripts,
    otherScripts: (snapshot.scriptFiles ?? []).filter((path) => !named.has(path)),
    installs: steps.flatMap((s) => (s.plugin?.package ? [{ step: s.id, title: s.title ?? s.id, package: s.plugin.package }] : [])),
    settings: steps.flatMap((s) => [
      ...(s.config ? [{ step: s.id, title: s.title ?? s.id, path: s.config.path, value: jsonText(s.config.value), runsCode: configRunsCode(s.config.path, s.config.value) }] : []),
      ...(s.plugin?.config ? [{ step: s.id, title: s.title ?? s.id, path: `plugins.entries.${s.plugin.id}.config`, value: jsonText(s.plugin.config), runsCode: true }] : []),
    ]),
    skills: steps.flatMap((s) => {
      const from = s.skill?.from;
      if (!s.skill || !from) return [];
      const runnable = new Set(s.skill.scripts);
      // A template saved before every file was listed names its instructions and its scripts.
      const paths = s.skill.files ?? ["SKILL.md", ...s.skill.scripts.filter((path) => path !== "SKILL.md")];
      const files = paths.map((path) => ({ path: `${from}/${path}`, is: path === "SKILL.md" ? ("instructions" as const) : runnable.has(path) ? ("runnable" as const) : ("file" as const) }));
      return [{ step: s.id, title: s.title ?? s.id, name: s.skill.name, files: files.sort((a, b) => Number(b.is === "instructions") - Number(a.is === "instructions")) }];
    }),
    // Left out when a template has none, so a template without them reads as it always did.
    ...(schedules.length ? { schedules } : {}),
    ...(mcpServers.length ? { mcpServers } : {}),
    writes: steps.flatMap((s) => (s.writes ? [{ step: s.id, title: s.title ?? s.id, path: s.writes.path, from: s.writes.from, ...(s.writes.from ? {} : { match: s.writes.match ?? "", line: s.writes.line ?? "" }), ...(workspaceSkill(s.writes.path) ? { skill: workspaceSkill(s.writes.path)! } : {}) }] : [])),
  };
}
const count = (n: number, one: string, many: string) => (n === 1 ? one : many.replace("%", String(n)));

/** The skills a template writes into the workspace with file or line steps (`skills/<name>/…`), each with its steps. */
export function workspaceSkills(runs: OrgTemplateRuns): Array<{ name: string; writes: OrgTemplateRuns["writes"] }> {
  const names = [...new Set(runs.writes.flatMap((w) => (w.skill ? [w.skill] : [])))];
  return names.map((name) => ({ name, writes: runs.writes.filter((w) => w.skill === name) }));
}

/** What the template does that runs code, in one sentence. Never "nothing" while the list below has something. */
export function runsSentence(runs: OrgTemplateRuns): string {
  const code = runs.settings.filter((s) => s.runsCode).length;
  const stdio = (runs.mcpServers ?? []).filter((m) => m.runs).length;
  const http = (runs.mcpServers ?? []).filter((m) => m.url).length;
  const jobs = (runs.schedules ?? []).length;
  const parts = [
    runs.scripts.length ? count(runs.scripts.length, "one step runs a script", "% steps run a script") : null,
    runs.installs.length ? count(runs.installs.length, "one installs a package", "% install a package") : null,
    code ? count(code, "one changes a setting that can run a command", "% change settings that can run a command") : null,
    runs.skills.length ? count(runs.skills.length, "one installs a skill the agent then follows", "% install a skill the agent then follows") : null,
    workspaceSkills(runs).length ? count(workspaceSkills(runs).length, "it writes a skill into the workspace, which the agent then follows", "it writes % skills into the workspace, which the agent then follows") : null,
    stdio ? count(stdio, "one adds an MCP server that runs a command on the agent", "% add an MCP server that runs a command on the agent") : null,
    http ? count(http, "one adds an MCP server the agent sends requests to and takes tools from", "% add an MCP server the agent sends requests to and takes tools from") : null,
    jobs ? count(jobs, "one schedules a job the agent then does by itself", "% schedule a job the agent then does by itself") : null,
  ].filter(Boolean);
  if (!parts.length) return runs.otherScripts.length ? "No step runs a script, installs a package or changes a setting that can run a command. It includes the script files listed below." : "No step runs a script, installs a package or changes a setting that can run a command.";
  const list = parts.length > 2 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts.join(" and ");
  return `On the agent, ${list}, as the agent's own user.`;
}

type Snapshots = { templateSnapshots?: Record<string, TemplateSnapshot> } | null | undefined;

/** A template by id for one agent: a system template, or the organization's as that agent was given it. */
export function templateOf(metadata: Snapshots, id: string | null | undefined): SystemTemplate | null {
  if (isOrgTemplateId(id)) return metadata?.templateSnapshots?.[id]?.template ?? null;
  return systemTemplate(id);
}

export function templateLabel(metadata: Snapshots, id: string | null | undefined): string | null {
  return (isOrgTemplateId(id) && metadata?.templateSnapshots?.[id]?.name) || templateName(id);
}

/** The snapshots to keep with an agent: only those of the templates named. */
export function snapshotsFor(metadata: Snapshots, ids: Array<string | null | undefined>, add?: { id: string; snapshot: TemplateSnapshot }): Record<string, TemplateSnapshot> {
  const kept: Record<string, TemplateSnapshot> = {};
  for (const id of ids) if (id && metadata?.templateSnapshots?.[id]) kept[id] = metadata.templateSnapshots[id];
  if (add) kept[add.id] = add.snapshot;
  return kept;
}

/** `secret:HUBSPOT_TOKEN` as words for a person. */
export function needLabel(need: string): string {
  const at = need.indexOf(":");
  const [kind, name] = at < 0 ? ["", need] : [need.slice(0, at), need.slice(at + 1)];
  if (kind === "secret") return `Add the secret ${name}`;
  if (kind === "channel") return `Connect ${name}`;
  if (kind === "person") return name.replaceAll("-", " ");
  return `${kind}: ${name}`;
}
