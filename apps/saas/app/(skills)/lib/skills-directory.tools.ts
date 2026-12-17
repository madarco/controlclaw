import { CONSOLE, PUBLIC, catalogTool, emptyInput, project } from "@/lib/tools/catalog-tool";
import { builtinSkillInputSchema, checkSkillInputSchema, saveSkillInputSchema, skillInputSchema } from "./org-skills.schema";
import type { SkillFileData } from "./org-skills.schema";
import { lookupImportInputSchema, saveImportInputSchema, type ImportPreview } from "./skill-import.schema";
import { removeSkillInputSchema } from "./skill-installs.schema";
import { saveCapturedSkillInputSchema, skillCaptureInputSchema, startSkillCaptureInputSchema } from "./skill-capture.schema";
import { agentNotesInputSchema, setSkillEnabledSchema } from "./skills.schema";
import { checkNotesInputSchema, notesInputSchema, saveNotesInputSchema } from "@/app/(notes)/lib/org-notes.schema";

/**
 * The organization's skills and shared notes, and a skill on one agent (docs/features/skills.md,
 * docs/features/shared-notes.md). Saving a file stays in the console (and its browser assistant):
 * a new version of a skill or set on the new-agents list reaches every new agent with no firewall
 * code, so no app may write one. Checking, looking up, deleting and the per-agent switches are here.
 */
/**
 * A look-up without the files' contents: they are a third party's text, and in a tool's answer they
 * would reach the model as if they were ControlClaw's. The person reads them on the Skills page.
 */
export function importLookupView(r: ImportPreview) {
  if (!r.ok) return r;
  const file = (f: SkillFileData) => ({
    path: f.path,
    bytes: r.sizes[f.path] ?? null,
    executable: f.executable,
    sha256: r.hashes[f.path] ?? null,
  });
  const skill = r.check.ok ? r.check.skill : null;
  return {
    ok: true as const,
    previewId: r.id,
    hash: r.hash,
    expiresAt: r.expiresAt,
    name: skill?.name ?? null,
    description: skill?.description ?? null,
    source: r.source,
    files: r.files.map(file),
    runnable: r.runnable,
    leftOut: r.leftOut,
    warnings: r.warnings,
    problems: r.check.ok ? [] : r.check.problems,
    clawhub: r.clawhub && { status: r.clawhub.status, checkedAt: r.clawhub.checkedAt, scanners: r.clawhub.scanners },
    existing: r.existing && { id: r.existing.id, version: r.existing.version, hash: r.existing.hash },
  };
}

export const tools = [
  catalogTool({
    name: "skill_builtin_get",
    surfaces: PUBLIC,
    description: "One of ControlClaw's own skills, with its files.",
    input: builtinSkillInputSchema,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.skills.directory.builtin(input, options),
    // Its files by name and size, never what is in them (as every skill read).
    select: (r) => project(r, "name version description files path bytes runnable hash"),
  }),
  catalogTool({
    name: "skills_for_new_agents",
    surfaces: PUBLIC,
    description: "The skills and sets of shared notes every new agent starts with.",
    input: emptyInput,
    permission: "viewAgents",
    readOnly: true,
    call: (client, _input, options) => client.skills.directory.forNewAgents(undefined, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "skill_check",
    surfaces: PUBLIC,
    description: "Check a skill's files before saving: what is wrong, and which files can be run. Stores nothing.",
    input: checkSkillInputSchema,
    permission: "manageAgents",
    readOnly: true,
    call: (client, input, options) => client.skills.directory.check(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "skill_save",
    surfaces: CONSOLE,
    description: "Save a skill in the organization's directory: a new one, or the next version of one (id). Run skill_check first. Agents get it only when it is installed, with the firewall's code, or when a new agent starts with it.",
    input: saveSkillInputSchema,
    permission: "manageAgents",
    readOnly: false,
    confirm: async (_client, input) => ({ effect: `Saves ${input.id ? "a new version of the skill" : "a new skill"} (${input.files.length} files) in the organization's directory. Running agents get it only when someone installs it with the firewall's code.` }),
    call: (client, input, options) => client.skills.directory.save(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "skill_delete",
    surfaces: PUBLIC,
    description: "Delete one of the organization's skills from the directory. Agents that have it keep their copy.",
    input: skillInputSchema,
    permission: "manageAgents",
    readOnly: false,
    confirm: async () => ({ effect: "Deletes the skill and its versions from the directory. Agents that have it keep their copy; it can no longer be installed." }),
    call: (client, input, options) => client.skills.directory.delete(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "skill_import_lookup",
    surfaces: PUBLIC,
    // Fetches from ClawHub or GitHub, which the person names: not offered as a harmless read.
    consequential: true,
    description: "Look up a skill on ClawHub (owner, slug, version) or GitHub (owner, repo, ref, path): its name, description and source, the checks, and each file of that exact version by path, size and hash (never its contents). Saving it is done in the console. Stores nothing.",
    input: lookupImportInputSchema,
    permission: "manageAgents",
    readOnly: false,
    call: (client, input, options) => client.skills.directory.import.lookup(input, options),
    select: importLookupView,
  }),
  catalogTool({
    name: "skill_import_save",
    surfaces: CONSOLE,
    description: "Save the skill skill_import_lookup showed (its previewId and hash): exactly those files, fetched nothing more.",
    input: saveImportInputSchema,
    permission: "manageAgents",
    readOnly: false,
    confirm: async () => ({ effect: "Saves the looked-up skill, exactly the files the lookup showed, in the organization's directory. Running agents get it only when someone installs it with the firewall's code." }),
    call: (client, input, options) => client.skills.directory.import.save(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "skill_agent_set_enabled",
    surfaces: PUBLIC,
    description: "Switch one skill on or off on one agent.",
    input: setSkillEnabledSchema,
    permission: "manageAgents",
    readOnly: false,
    agent: { target: "vmId", self: "direct", narrowing: (i) => !i.enabled, what: "Switch one of your skills off (on: true is asked of your owner)", title: (i, t) => `${i.enabled ? "Switch on" : "Switch off"} the skill ${i.name} on ${t}` },
    call: (client, input, options) => client.skills.setEnabled(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "skill_agent_remove",
    surfaces: PUBLIC,
    description: "Remove from one agent a skill the directory installed on it. If the agent changed its copy, it answers changed; ask again with evenIfChanged.",
    input: removeSkillInputSchema,
    permission: "manageAgents",
    readOnly: false,
    call: (client, input, options) => client.skills.remove(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "skill_agent_restore",
    surfaces: PUBLIC,
    description: "Put a skill back on one agent as the organization installed it, after it was changed there. No code: the agent takes only the version its own record names.",
    input: agentNotesInputSchema,
    permission: "manageAgents",
    readOnly: false,
    call: (client, input, options) => client.skills.restore(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "notes_agent_remove",
    surfaces: PUBLIC,
    description: "Remove a set of shared notes from one agent.",
    input: agentNotesInputSchema,
    permission: "manageAgents",
    readOnly: false,
    call: (client, input, options) => client.skills.removeNotes(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "notes_agent_restore",
    surfaces: PUBLIC,
    description: "Put a set of shared notes back on one agent as it was sent, after it was changed there.",
    input: agentNotesInputSchema,
    permission: "manageAgents",
    readOnly: false,
    call: (client, input, options) => client.skills.restoreNotes(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "skill_capture_start",
    surfaces: PUBLIC,
    description: "Ask an agent to send one of its own skills, to save it in the directory (replace drops a waiting draft).",
    input: startSkillCaptureInputSchema,
    permission: "manageAgents",
    readOnly: false,
    call: (client, input, options) => client.skills.capture.start(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "skill_capture_draft",
    surfaces: CONSOLE,
    description: "What an agent sent for a skill: its files, to read before saving.",
    input: skillCaptureInputSchema,
    permission: "manageAgents",
    readOnly: true,
    call: (client, input, options) => client.skills.capture.draft(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "skill_capture_save",
    surfaces: CONSOLE,
    description: "Save a skill an agent sent, with the files as read (a new skill, or the next version of id).",
    input: saveCapturedSkillInputSchema,
    permission: "manageAgents",
    readOnly: false,
    confirm: async () => ({ effect: "Saves the skill the agent sent, with these files, in the organization's directory. Running agents get it only when someone installs it with the firewall's code." }),
    call: (client, input, options) => client.skills.capture.save(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "skill_capture_discard",
    surfaces: PUBLIC,
    description: "Drop an agent's skill request or the draft it sent.",
    input: skillCaptureInputSchema,
    permission: "manageAgents",
    readOnly: false,
    call: (client, input, options) => client.skills.capture.discard(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "notes_check",
    surfaces: PUBLIC,
    description: "Check a set of shared notes before saving: what is wrong, and its size. Stores nothing.",
    input: checkNotesInputSchema,
    permission: "manageAgents",
    readOnly: true,
    call: (client, input, options) => client.notes.check(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "notes_save",
    surfaces: CONSOLE,
    description: "Save a set of shared notes (a new one, or the next version of id): Markdown files, and the one file in every conversation, if any. Agents get it only when it is installed, with the firewall's code, or when a new agent starts with it.",
    input: saveNotesInputSchema,
    permission: "manageAgents",
    readOnly: false,
    confirm: async (_client, input) => ({ effect: `Saves ${input.id ? "a new version of" : "the new"} set "${input.title}" (${input.files.length} files). Agents read shared notes as they work; running agents get it only when someone installs it with the firewall's code.` }),
    call: (client, input, options) => client.notes.save(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "notes_delete",
    surfaces: PUBLIC,
    description: "Delete a set of shared notes. Agents that have it keep their copy.",
    input: notesInputSchema,
    permission: "manageAgents",
    readOnly: false,
    confirm: async () => ({ effect: "Deletes the set and its versions. Agents that have it keep their copy; it can no longer be installed." }),
    call: (client, input, options) => client.notes.delete(input, options),
    select: (r) => r,
  }),
];
