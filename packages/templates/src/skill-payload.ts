import { stringify } from "yaml";
import type { SkillSetup } from "./schema";
import { checkDirectorySkill, type DirectorySkill } from "./skill-directory";
import type { SkillFile } from "./skill-files";
import { carriedSkillFolder, SKILL_LIMITS, SKILL_NAME } from "./skill-names";

/**
 * One skill of the console's skills directory, as it is handed to an agent
 * (docs/plans/skills-directory.md). Not a template bundle: a skill may be larger than a template's
 * files and may hold files that are not text, so it travels as its own payload, one skill at a time.
 *
 * The console builds it from a stored version; `cc-runbook skill` reads it on the agent. Both go
 * through `checkDirectorySkill`, so the agent accepts exactly what the console would store, and the
 * hash it compares is the hash of the skill's own files (`hashSkillFiles`), which is the one the
 * owner is shown and the one the agent later reports for the installed folder. What is outside
 * that hash is only how the skill is recorded and switched: its id, its version, on or off.
 */

export const SKILL_PAYLOAD_ID = /^sks-[a-z0-9]{8,40}$/;
export function isSkillPayloadId(id: string | null | undefined): id is string {
  return !!id && SKILL_PAYLOAD_ID.test(id);
}
/** The most an agent reads for one payload: a skill at its limit, as base64, with room for the JSON around it. */
export const SKILL_PAYLOAD_MAX_BYTES = Math.ceil((SKILL_LIMITS.totalBytes * 4) / 3) + 256 * 1024;

export type SkillPayloadFile = { path: string; executable: boolean; content: string; encoding: "utf8" | "base64" };
export type SkillPayload = {
  kind: "skill";
  /** The hash of the skill's files. */
  hash: string;
  skill: { name: string; id: string; version: number; enabled: boolean };
  files: SkillPayloadFile[];
};

const ID = /^[a-z0-9-]{1,64}$/;

/** A payload read from JSON, with its files as bytes, or null when it is not one. */
export function parseSkillPayload(raw: unknown): { payload: SkillPayload; files: SkillFile[] } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as { kind?: unknown; hash?: unknown; skill?: unknown; files?: unknown };
  const skill = r.skill as Partial<SkillPayload["skill"]> | null | undefined;
  if (r.kind !== "skill" || typeof r.hash !== "string" || !/^[0-9a-f]{64}$/.test(r.hash) || !skill || typeof skill !== "object") return null;
  if (typeof skill.name !== "string" || !SKILL_NAME.test(skill.name) || typeof skill.id !== "string" || !ID.test(skill.id) || !Number.isInteger(skill.version) || (skill.version as number) < 1 || typeof skill.enabled !== "boolean") return null;
  if (!Array.isArray(r.files) || r.files.length > SKILL_LIMITS.files + 8) return null;
  const files: SkillFile[] = [];
  const kept: SkillPayloadFile[] = [];
  for (const entry of r.files as Array<Partial<SkillPayloadFile> | null>) {
    if (!entry || typeof entry.path !== "string" || typeof entry.content !== "string" || typeof entry.executable !== "boolean" || (entry.encoding !== "utf8" && entry.encoding !== "base64")) return null;
    const content = Buffer.from(entry.content, entry.encoding);
    // One content has one spelling: base64 that does not encode back to itself is not taken.
    if (entry.encoding === "base64" && content.toString("base64") !== entry.content) return null;
    files.push({ path: entry.path, executable: entry.executable, content });
    kept.push({ path: entry.path, executable: entry.executable, content: entry.content, encoding: entry.encoding });
  }
  return { payload: { kind: "skill", hash: r.hash, skill: { name: skill.name, id: skill.id, version: skill.version as number, enabled: skill.enabled }, files: kept }, files };
}

/**
 * The payload's skill, checked as the console checks one before storing it, with the name and the
 * hash the payload says. `wrong-hash`: a valid skill, and not the one that was named.
 */
export function checkSkillPayload(parsed: { payload: SkillPayload; files: SkillFile[] }): { ok: true; skill: DirectorySkill } | { ok: false; why: "invalid" | "wrong-hash"; problems: string[] } {
  const checked = checkDirectorySkill(parsed.files);
  if (!checked.ok) return { ok: false, why: "invalid", problems: checked.problems };
  if (checked.skill.name !== parsed.payload.skill.name) return { ok: false, why: "invalid", problems: [`SKILL.md names the skill ${checked.skill.name}, and it was sent as ${parsed.payload.skill.name}`] };
  if (checked.skill.hash !== parsed.payload.hash) return { ok: false, why: "wrong-hash", problems: ["the files are not the ones that were named (the hash is different)"] };
  return { ok: true, skill: checked.skill };
}

/** The id of the step that installs the skill; a setup step with that id moves it aside. */
export function installStepId(setup: SkillSetup | null): string {
  const taken = new Set((setup?.steps ?? []).map((s) => s.id));
  let id = "install-skill";
  while (taken.has(id)) id += "-x";
  return id;
}

/**
 * The `template.yaml` a payload is run as: the skill's own settings steps, as its `controlclaw.yaml`
 * has them, then the step that installs the skill from the folder beside it. Made on the agent from
 * the checked files, so no step comes from anywhere but the skill itself.
 */
export function payloadTemplateYaml(skill: Pick<DirectorySkill, "name" | "setup">, enabled: boolean): string {
  return stringify({
    name: "skill",
    steps: [
      ...(skill.setup?.steps ?? []).map((s) => ({ id: s.id, ...(s.title ? { title: s.title } : {}), "controlclaw.setting": { tool: s.spec.tool, values: s.spec.values } })),
      { id: installStepId(skill.setup), title: `Install the skill ${skill.name}`, "openclaw.skill": { name: skill.name, from: carriedSkillFolder(skill.name), enabled } },
    ],
  });
}
