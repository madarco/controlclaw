import type { LoadedTemplate } from "./load";
import { bundlePath } from "./ids";
import { pluginId, type Todo } from "./schema";

export * from "./ids";

/**
 * What the console keeps about a template: its steps without their content (id, kind, title,
 * needs), the values of its `controlclaw.setting` steps, which the console confirms, and its to-do
 * list. The same shape for a template of the release and for one an organization keeps. Reads
 * nothing from disk.
 */
export type TemplateSummaryStep = {
  id: string;
  kind: string;
  title: string | null;
  optional: boolean;
  needs: string[];
  /** The bundle the step comes from, when the template uses one. Its files are under `bundles/<bundle>/`. */
  bundle?: string;
  setting?: { tool: string; values: Record<string, unknown> };
  /** A file the agent edits afterwards: written only if it is not there, so the console can say "kept as it is". */
  ifMissing?: true;
  /** The scripts of a `run` step, as paths in the template. */
  run?: { apply: string; verify: string };
  /** An `openclaw.plugin` step: the plugin, the package it installs when it names one, and the settings it gives the plugin. */
  plugin?: { id: string; package: string | null; config?: Record<string, unknown> };
  /** An `openclaw.config` step: the path and the value it sets. Shown in full to whoever confirms: a setting can add something that runs a command. */
  config?: { path: string; value: unknown };
  /**
   * A `file` or `line` step: the file in the agent's workspace it writes. A `file` step names the
   * template's file it comes from; a `line` step carries its pattern and the line it puts there.
   */
  writes?: { path: string; from: string | null; match?: string; line?: string };
  /**
   * An `openclaw.skill` step: the skill, the template's folder it comes from (null when the step
   * only switches a skill, or names one from the directory), the hash of the skill's files, which
   * is what the agent's installed folder has while nobody changed it, and every file of the skill
   * as a path inside its folder. All of them are installed, and the instructions can tell the agent
   * to run any of them, so all of them are shown before a person confirms. `scripts` are the ones
   * marked as runnable or starting with `#!`.
   */
  skill?: { name: string; from: string | null; enabled: boolean; hash: string | null; files: string[]; scripts: string[] };
  /** An `openclaw.notes` step: the set, the template's folder it comes from (null for one of the console's sets), its hash and its files. Markdown only: nothing in it is run. */
  notes?: { set: string; from: string | null; hash: string | null; files: string[] };
  /**
   * An `openclaw.schedule` step: the job, when it runs and the whole of what the agent is asked
   * each time. Shown in full to whoever confirms: the agent does it by itself, with nobody asking.
   */
  schedule?: { name: string; cron: string | null; every: string | null; timeZone: string | null; message: string; deliver: "announce" | "none"; enabled: boolean };
  /**
   * An `openclaw.mcp` step, in full: a command OpenClaw starts as the agent's user, or an address
   * the agent sends requests to and takes tools from, with its headers and `env` as written.
   */
  mcp?: { name: string; url: string | null; transport: string | null; headers: Record<string, string>; command: string | null; args: string[]; env: Record<string, string>; tools: { include?: string[]; exclude?: string[] } | null; enabled: boolean; /** The organization's own server of that name (Integrations): no address or credential in the template. */ managed?: boolean };
};
export type TemplateSummary = { id: string; description: string | null; hash: string; todo: Todo[]; steps: TemplateSummaryStep[]; /** The name in its `template.yaml`. A bundle is used by this name. */ name?: string; /** The bundles the template uses, by name, in the order they run. */ uses?: string[] };

export function templateSummary(id: string, template: LoadedTemplate): TemplateSummary {
  const uses = [...new Set(template.steps.flatMap((step) => (step.bundle ? [step.bundle] : [])))];
  /** A file a step names, as its path among the template's files: a bundle's are under its folder. */
  const at = (step: { bundle: string | null }, relative: string) => `${step.bundle ? `bundles/${step.bundle}/` : ""}${bundlePath(relative)}`;
  return {
    id,
    description: template.description,
    hash: template.hash,
    todo: template.todo,
    name: template.name,
    ...(uses.length ? { uses } : {}),
    steps: template.steps.map((step) => ({
      id: step.id,
      ...(step.bundle ? { bundle: step.bundle } : {}),
      kind: step.kind,
      title: step.title,
      optional: step.optional,
      needs: step.needs,
      ...(step.kind === "controlclaw.setting" ? { setting: { tool: step.spec.tool, values: step.spec.values } } : {}),
      ...(step.kind === "file" && step.spec.ifMissing ? { ifMissing: true as const } : {}),
      ...(step.kind === "run" ? { run: { apply: at(step, step.spec.apply), verify: at(step, step.spec.verify) } } : {}),
      ...(step.kind === "openclaw.plugin" ? { plugin: { id: pluginId(step.spec), package: step.spec.package ?? null, ...(step.spec.config && Object.keys(step.spec.config).length ? { config: step.spec.config } : {}) } } : {}),
      ...(step.kind === "openclaw.config" ? { config: { path: step.spec.path, value: step.spec.value } } : {}),
      ...(step.kind === "file" ? { writes: { path: step.spec.path, from: at(step, step.spec.from) } } : {}),
      ...(step.kind === "openclaw.skill" ? { skill: { name: step.spec.name, from: step.spec.from ? at(step, step.spec.from) : null, enabled: step.spec.enabled, hash: step.skill?.hash ?? null, files: step.skill?.files ?? [], scripts: step.skill?.scripts ?? [] } } : {}),
      ...(step.kind === "openclaw.notes" ? { notes: { set: step.spec.set, from: step.spec.from ? at(step, step.spec.from) : null, hash: step.notes?.hash ?? null, files: step.notes?.files ?? [] } } : {}),
      ...(step.kind === "openclaw.schedule" ? { schedule: { name: step.spec.name, cron: step.spec.cron ?? null, every: step.spec.every ?? null, timeZone: step.spec.timeZone ?? null, message: step.spec.message, deliver: step.spec.deliver, enabled: step.spec.enabled } } : {}),
      ...(step.kind === "openclaw.mcp" ? { mcp: { name: step.spec.name, url: step.spec.url ?? null, transport: step.spec.transport ?? null, headers: step.spec.headers ?? {}, command: step.spec.command ?? null, args: step.spec.args ?? [], env: step.spec.env ?? {}, tools: step.spec.tools ?? null, enabled: step.spec.enabled, ...(step.spec.managed ? { managed: true } : {}) } } : {}),
      ...(step.kind === "line" ? { writes: { path: step.spec.file, from: null, match: step.spec.match, line: step.spec.line } } : {}),
    })),
  };
}
