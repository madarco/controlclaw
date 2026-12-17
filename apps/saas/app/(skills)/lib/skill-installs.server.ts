import "server-only";
import { createHash } from "node:crypto";
import { and, count, desc, eq, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { ORPCError } from "@orpc/server";
import { checkDirectorySkill } from "@controlclaw/templates/skill-directory";
import { checkNotesSet, type NotesPayload } from "@controlclaw/templates/notes-directory";
import { NOTES_LIMITS, SKILL_DIRECTORY_LIMITS } from "@controlclaw/templates/skill-names";
import { isSkillPayloadId, type SkillPayload } from "@controlclaw/templates/skill-payload";
import { isNotesPayloadId } from "@controlclaw/templates/notes-directory";
import { cuid, db } from "@/lib/db";
import { agentSkill, orgSkill, orgSkillDefault, orgSkillVersion, skillApply, type AgentSkillState, type DirectoryKind } from "@/lib/db/schema/skills";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { issueApplyGrant, mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { isSettingTool } from "@/app/(templates)/lib/setting-tools.server";
import { templateOf } from "@/app/(templates)/lib/system-templates";
import { removeVmNotes, removeVmSkill, restoreVmNotes, restoreVmSkill, VmAgentHttpError } from "@/app/(vm)/lib/vm-command";
import type { SkillsStartReport, StartSkill, StartSkillView } from "./skill-installs.schema";

/**
 * Skills of the directory on agents (docs/features/skills.md): the list every new agent starts
 * with, handing those skills to a new agent and taking its report, removing one from an agent, and
 * the record of it all in `agent_skill`.
 *
 * Rules:
 * - A new agent gets its skills at create, when no confirmation code is asked: pressing Create is
 *   the confirmation, as it is for the agent's template. The agent itself takes them once, in its
 *   first hours. Nothing here installs a skill on an agent that is already at work: that is an
 *   apply, with its code, and is not built in this file.
 * - An agent is handed only the versions this server recorded for it (`agent_skill`), checked again
 *   before they go out, and only while that hand-out is open.
 * - What the agent reports is taken only for the hand-out on record, and only about its skills.
 * - Removing takes something away and never adds: no code. Only a skill this server installed.
 */

type Actor = { userId: string; organizationId: string; memberRole: MemberRole };

/** How long a new agent is handed the skills it starts with: as long as the confirmation Create gives. */
export const START_SKILLS_MINUTES = 60;
/** The id an agent fetches one version by: `sks-…` for a skill, `snt-…` for a set of shared notes. */
export const payloadIdOf = (versionId: string, kind: DirectoryKind = "skill") => `${kind === "notes" ? "snt" : "sks"}-${versionId}`;
/** How many of each kind a new agent starts with at most. */
const MOST: Record<DirectoryKind, number> = { skill: SKILL_DIRECTORY_LIMITS.defaults, notes: NOTES_LIMITS.defaults };
/** The feature a new agent's software reports when it can take the shared notes it starts with. */
export const NOTES_FEATURE = "notes_start";

function mustManage(actor: Pick<Actor, "memberRole">): void {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can change the organization’s skills." });
}

/** The organization's skills and notes sets that are on the list for new agents, each at its current version. Skills first. */
async function defaultRows(organizationId: string) {
  const rows = await db
    .select({ kind: orgSkill.kind, skillId: orgSkill.id, name: orgSkill.name, title: orgSkill.title, runnable: orgSkill.runnableCount, fileCount: orgSkill.fileCount, versionId: orgSkillVersion.id, version: orgSkillVersion.version, hash: orgSkillVersion.hash, settings: sql<number>`coalesce(jsonb_array_length(${orgSkillVersion.setup}->'steps'), 0)` })
    .from(orgSkillDefault)
    .innerJoin(orgSkill, and(eq(orgSkill.organizationId, orgSkillDefault.organizationId), eq(orgSkill.kind, orgSkillDefault.kind), eq(orgSkill.name, orgSkillDefault.name), isNull(orgSkill.deletedAt)))
    .innerJoin(orgSkillVersion, eq(orgSkillVersion.id, orgSkill.currentVersionId))
    .where(and(eq(orgSkillDefault.organizationId, organizationId), eq(orgSkillDefault.source, "organization")))
    .orderBy(desc(orgSkill.kind), orgSkill.name)
    .limit(MOST.skill + MOST.notes);
  return rows;
}

/** What a new agent would start with now, for the New agent dialog to say before Create. */
export async function startSkillsView(organizationId: string): Promise<StartSkillView[]> {
  return (await defaultRows(organizationId)).map((r) => ({ kind: r.kind, id: r.skillId, name: r.name, title: r.title, versionId: r.versionId, version: r.version, fileCount: r.fileCount, runnable: r.runnable, settings: Number(r.settings) || 0 }));
}

/** The same list, pinned: each one's version and hash as they are at this moment. */
export async function resolveStartSkills(organizationId: string): Promise<StartSkill[]> {
  return (await defaultRows(organizationId)).map((r) => ({ ...(r.kind === "notes" ? { kind: "notes" as const } : {}), name: r.name, source: "organization" as const, skillId: r.skillId, versionId: r.versionId, hash: r.hash }));
}

/** What Create answers when the list it was shown is not the list any more. The dialog reads the list again and shows it. */
export const START_SKILLS_CHANGED = "The skills a new agent starts with changed while this was open. They are shown again: read them, then create.";

/**
 * The skills Create confirms: the list as it is now, and only if it is exactly the list the person
 * was shown (`shown`: the version ids in the dialog). Pressing Create is the confirmation for these
 * skills, so it must be for what was on the screen: a skill marked meanwhile, or a new version of
 * one, is refused and shown, never installed unseen. A caller that showed no list confirms none.
 */
export async function confirmedStartSkills(organizationId: string, shown: string[] | undefined): Promise<StartSkill[]> {
  if (shown === undefined) return [];
  const now = await resolveStartSkills(organizationId);
  const ids = new Set(now.map((s) => s.versionId));
  if (ids.size !== new Set(shown).size || shown.some((id) => !ids.has(id))) throw new ORPCError("PRECONDITION_FAILED", { message: START_SKILLS_CHANGED });
  return now;
}

/** The names on the list for new agents, of one kind. */
export async function defaultSkillNames(organizationId: string, kind: DirectoryKind = "skill"): Promise<Set<string>> {
  const rows = await db.select({ name: orgSkillDefault.name }).from(orgSkillDefault).where(and(eq(orgSkillDefault.organizationId, organizationId), eq(orgSkillDefault.source, "organization"), eq(orgSkillDefault.kind, kind)));
  return new Set(rows.map((r) => r.name));
}

/** Puts one of the organization's skills or notes sets on the list for new agents, or takes it off. Running agents are not touched. */
export async function setSkillDefault(actor: Actor, input: { id: string; on: boolean }): Promise<void> {
  mustManage(actor);
  const [skill] = await db.select({ name: orgSkill.name, kind: orgSkill.kind }).from(orgSkill).where(and(eq(orgSkill.id, input.id), eq(orgSkill.organizationId, actor.organizationId), isNull(orgSkill.deletedAt))).limit(1);
  if (!skill) throw new ORPCError("NOT_FOUND");
  const mine = and(eq(orgSkillDefault.organizationId, actor.organizationId), eq(orgSkillDefault.source, "organization"), eq(orgSkillDefault.kind, skill.kind));
  if (input.on) {
    const full = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`org_skill:${actor.organizationId}`}))`);
      const [{ total } = { total: 0 }] = await tx.select({ total: count() }).from(orgSkillDefault).where(and(mine, ne(orgSkillDefault.name, skill.name)));
      if (total >= MOST[skill.kind]) return true;
      await tx.insert(orgSkillDefault).values({ organizationId: actor.organizationId, source: "organization", kind: skill.kind, name: skill.name, addedByUserId: actor.userId }).onConflictDoNothing();
      return false;
    });
    if (full) throw new ORPCError("BAD_REQUEST", { message: `A new agent starts with at most ${MOST[skill.kind]} ${skill.kind === "notes" ? "sets of notes" : "skills"}. Take one off the list first.` });
  } else {
    await db.delete(orgSkillDefault).where(and(mine, eq(orgSkillDefault.name, skill.name)));
  }
  if (skill.kind === "notes") await emit({ type: "org_notes.default_changed", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { notes: input.id, notesName: skill.name, on: input.on } });
  else await emit({ type: "org_skill.default_changed", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { skill: input.id, skillName: skill.name, on: input.on } });
}

/** What was pinned for a new agent and is gone: deleted from the directory since. */
export type SkippedAtCreate = { kind: DirectoryKind; name: string };

/**
 * Records the skills a new agent starts with, and gives the confirmation for their ControlClaw
 * settings steps: pressing Create is that confirmation, as for the agent's template. `skills` is
 * the list that was confirmed, pinned (`confirmedStartSkills`, or a batch's list).
 *
 * The agent's template has the last word on two things: a skill it carries itself is the
 * template's to install, and a skill it switches off is installed switched off.
 *
 * A skill or a set of notes that was deleted since it was pinned is not handed out; it is named in `skipped`.
 *
 * Never throws: a skill must not be able to fail the creation of an agent.
 */
export async function attachSkillsAtCreate(input: { vmId: string; organizationId: string; actor: Actor | null; skills: StartSkill[]; restoringFromBackup?: boolean }): Promise<{ skipped: SkippedAtCreate[] }> {
  const skipped: SkippedAtCreate[] = [];
  try {
    // A restore brings its own setup, skills included.
    if (input.restoringFromBackup) return { skipped };
    const wanted = input.skills.filter((s) => s.source === "organization" && s.skillId && s.versionId).slice(0, MOST.skill + MOST.notes);
    if (!wanted.length) return { skipped };
    const [config] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, input.vmId)).limit(1);
    const steps = (config?.metadata?.templateApply ? templateOf(config.metadata, config.metadata.template)?.steps : null) ?? [];
    const carried = new Set(steps.flatMap((s) => (s.skill?.from ? [s.skill.name] : [])));
    const off = new Set(steps.flatMap((s) => (s.skill && !s.skill.from && !s.skill.enabled ? [s.skill.name] : [])));
    // What the template carries or switches off is about skills: a set of notes is not a skill of the same name.
    const isNotes = (s: { kind?: DirectoryKind }) => s.kind === "notes";
    const skills = wanted.filter((s) => isNotes(s) || !carried.has(s.name));
    if (!skills.length) return { skipped };

    // Only versions this organization still has, with the hash that was pinned, of a skill that is still in the directory.
    const versions = await db
      .select({ id: orgSkillVersion.id, hash: orgSkillVersion.hash, setup: orgSkillVersion.setup })
      .from(orgSkillVersion)
      .innerJoin(orgSkill, and(eq(orgSkill.id, orgSkillVersion.skillId), isNull(orgSkill.deletedAt)))
      .where(and(eq(orgSkillVersion.organizationId, input.organizationId), inArray(orgSkillVersion.id, skills.map((s) => s.versionId as string))));
    const byId = new Map(versions.map((v) => [v.id, v]));
    const applyId = cuid();
    const entries: Array<{ kind?: DirectoryKind; name: string; skillId: string; versionId: string; hash: string; enabled: boolean; grantId: string | null; settingsWaiting?: boolean }> = [];
    for (const skill of skills) {
      const version = byId.get(skill.versionId as string);
      if (!version || version.hash !== skill.hash) {
        skipped.push({ kind: isNotes(skill) ? "notes" : "skill", name: skill.name });
        continue;
      }
      if (isNotes(skill)) {
        // Notes have no settings and no switch: they are files.
        entries.push({ kind: "notes", name: skill.name, skillId: skill.skillId as string, versionId: version.id, hash: version.hash, enabled: true, grantId: null });
        continue;
      }
      let grantId: string | null = null;
      const settings = (version.setup?.steps ?? []).filter((s) => isSettingTool(s.spec.tool));
      if (settings.length && input.actor && mayApply(input.actor.memberRole)) {
        // One confirmation per skill, named by the payload the agent runs it as. A skill whose
        // settings cannot be confirmed is still installed; its settings wait, and the pages say so.
        grantId = await issueApplyGrant(input.actor, { templateName: payloadIdOf(version.id), vmIds: [input.vmId], steps: settings.map((s) => ({ stepId: s.id, tool: s.spec.tool, values: s.spec.values })) }, { minutes: START_SKILLS_MINUTES, label: `the setup of the skill ${skill.name}` })
          .then((grant) => grant.grantId)
          .catch(() => null);
      }
      entries.push({ name: skill.name, skillId: skill.skillId as string, versionId: version.id, hash: version.hash, enabled: !off.has(skill.name), grantId, ...(settings.length && !grantId ? { settingsWaiting: true } : {}) });
    }
    if (!entries.length) return { skipped };
    const payloadHash = createHash("sha256").update(entries.map((e) => `${e.kind ?? "skill"}:${e.name}:${e.hash}:${e.enabled}`).sort().join("\n")).digest("hex");
    await db.transaction(async (tx) => {
      await tx.insert(skillApply).values({ id: applyId, organizationId: input.organizationId, kind: "create", payloadHash, skills: entries, vmIds: [input.vmId], createdByUserId: input.actor?.userId ?? null, status: "live" });
      await tx
        .insert(agentSkill)
        .values(entries.map((e) => ({ id: cuid(), organizationId: input.organizationId, vmId: input.vmId, kind: e.kind ?? ("skill" as const), name: e.name, source: "organization" as const, skillId: e.skillId, versionId: e.versionId, hash: e.hash, state: "asked" as const, applyId, byUserId: input.actor?.userId ?? null })))
        .onConflictDoNothing();
    });
  } catch (error) {
    console.error("[skills] could not record the skills a new agent starts with", { vmId: input.vmId, error });
  }
  return { skipped };
}

/**
 * The hand-out of a new agent's skills that is still open for this agent, if any. One that ran out
 * of time is closed here: what was not installed by then is marked so.
 */
async function openStart(vmRow: { id: string; organizationId: string; name?: string }, now = new Date()) {
  const [apply] = await db
    .select()
    .from(skillApply)
    .where(and(eq(skillApply.organizationId, vmRow.organizationId), eq(skillApply.kind, "create"), eq(skillApply.status, "live"), sql`${skillApply.vmIds} ? ${vmRow.id}`))
    .limit(1);
  if (!apply) return null;
  if (now.getTime() - apply.createdAt.getTime() < START_SKILLS_MINUTES * 60_000) return apply;
  await closeStart(apply.id, { id: vmRow.id, organizationId: vmRow.organizationId, name: vmRow.name ?? null });
  return null;
}

/** The feature a new agent's software reports when it can take the skills it starts with. */
export const START_FEATURE = "skills_start";

/**
 * Closes every hand-out whose time is up: of one organization (when one of its pages reads the
 * skills), or of all (the sweep). A hand-out otherwise closes when its agent next asks; an agent
 * that was deleted, or never came up, never asks, and its hand-out would stay open, hold its
 * versions and read "Waiting for the agent" for ever.
 */
export async function closeStaleStarts(organizationId?: string, now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - START_SKILLS_MINUTES * 60_000);
  const stale = await db
    .select({ id: skillApply.id, organizationId: skillApply.organizationId, vmIds: skillApply.vmIds })
    .from(skillApply)
    .where(and(eq(skillApply.kind, "create"), eq(skillApply.status, "live"), lt(skillApply.createdAt, before), ...(organizationId ? [eq(skillApply.organizationId, organizationId)] : [])))
    .limit(200);
  for (const apply of stale) for (const vmId of apply.vmIds) await closeStart(apply.id, { id: vmId, organizationId: apply.organizationId, name: null });
  return stale.length;
}

/**
 * Ends a hand-out. A skill with no result is marked as not installed (or with `why`, when the
 * agent could take none and that is not a failure), and a row that is not installed lets go of its
 * version: only `installed` still needs those files to be known.
 */
async function closeStart(applyId: string, agent: { id: string; organizationId: string; name: string | null }, why: "failed" | "unsupported" | "not-new" = "failed"): Promise<void> {
  const rows = await db.transaction(async (tx) => {
    const [closed] = await tx.update(skillApply).set({ status: "done", updatedAt: new Date() }).where(and(eq(skillApply.id, applyId), eq(skillApply.status, "live"))).returning({ id: skillApply.id });
    if (!closed) return null;
    const ended = await tx.update(agentSkill).set({ state: why, updatedAt: new Date() }).where(and(eq(agentSkill.vmId, agent.id), eq(agentSkill.applyId, applyId), eq(agentSkill.state, "asked"))).returning({ kind: agentSkill.kind });
    await tx.update(agentSkill).set({ versionId: null }).where(and(eq(agentSkill.vmId, agent.id), eq(agentSkill.applyId, applyId), inArray(agentSkill.state, ["failed", "kept", "deleted", "unsupported", "not-new"])));
    const all = await tx.select({ kind: agentSkill.kind, name: agentSkill.name, state: agentSkill.state }).from(agentSkill).where(and(eq(agentSkill.vmId, agent.id), eq(agentSkill.applyId, applyId)));
    return Object.assign(all, { ended: ended.map((r) => r.kind) });
  });
  // Nothing to say about an agent that is gone: its rows went with it.
  if (!rows?.length) return;
  const [named] = agent.name ? [{ name: agent.name }] : await db.select({ name: vm.name }).from(vm).where(eq(vm.id, agent.id)).limit(1);
  const failed = rows.filter((r) => r.state === "failed").map((r) => r.name);
  // Skills and sets of notes are counted apart, so Activity says what the agent started with, and without.
  const of = (kind: DirectoryKind) => rows.filter((r) => r.kind === kind);
  await emit({
    type: "skill.started",
    organizationId: agent.organizationId,
    payload: { vmId: agent.id, name: named?.name ?? null, installed: of("skill").filter((r) => r.state === "installed").length, notes: of("notes").filter((r) => r.state === "installed").length, failed, // "Without" names what this close ended, not what was said before: notes already recorded as not taken have their own row.
      ...(why === "failed" ? {} : { reason: why, without: rows.ended.includes("skill") && rows.ended.includes("notes") ? "both" : rows.ended.includes("notes") ? "notes" : "skills" }) },
  });
}

/** What a new agent is told when it asks: the skills it starts with, each as a payload to fetch. Null when there is nothing (left) to hand out. */
export async function startSkillsFor(vmRow: { id: string; organizationId?: string | null; role: string; name?: string; software?: { features?: string[] } | null }): Promise<{ id: string; items: Array<{ payload: string; hash: string; runId: string | null }> } | null> {
  if (vmRow.role !== "openclaw" || !vmRow.organizationId) return null;
  const agent = { id: vmRow.id, organizationId: vmRow.organizationId, name: vmRow.name };
  const apply = await openStart(agent);
  if (!apply) return null;
  // The software that is asking says what it can do (the route adds it to what the box reported).
  // One that cannot start with skills would ignore them: said now, as what it is, not after two
  // hours of "waiting" as a failure.
  if (!vmRow.software?.features?.includes(START_FEATURE)) {
    await closeStart(apply.id, { ...agent, name: vmRow.name ?? null }, "unsupported");
    return null;
  }
  // The same for shared notes, by themselves: software that starts with skills and not yet with
  // notes gets its skills, and its notes are said as what they are.
  const takesNotes = vmRow.software.features.includes(NOTES_FEATURE);
  // With nothing but notes in the hand-out there is nothing this agent can take: closing it below records the notes and says so, once.
  if (!takesNotes && apply.skills.some((s) => s.kind === "notes") && apply.skills.some((s) => s.kind !== "notes")) {
    const marked = await db
      .update(agentSkill)
      .set({ state: "unsupported", versionId: null, updatedAt: new Date() })
      .where(and(eq(agentSkill.vmId, vmRow.id), eq(agentSkill.applyId, apply.id), eq(agentSkill.kind, "notes"), eq(agentSkill.state, "asked")))
      .returning({ name: agentSkill.name });
    // Said on Activity once, when it is recorded. With nothing else to hand out, closing the hand-out below says it.
    // A row that cannot be written must not fail the agent's ask: the notes are recorded either way.
    if (marked.length) await emit({ type: "notes.not_started", organizationId: vmRow.organizationId, payload: { vmId: vmRow.id, name: vmRow.name ?? null, sets: marked.map((m) => m.name) } }).catch(() => undefined);
  }
  const items = apply.skills.flatMap((s) => (s.versionId && (takesNotes || s.kind !== "notes") ? [{ payload: payloadIdOf(s.versionId, s.kind), hash: s.hash, runId: s.grantId ?? null }] : []));
  if (items.length) return { id: apply.id, items };
  // Nothing this agent can take is left: the hand-out is over, and nothing failed.
  await closeStart(apply.id, { ...agent, name: vmRow.name ?? null }, "unsupported");
  return null;
}

/**
 * One skill, for the agent it was recorded for. Only a version in that agent's open hand-out, with
 * the hash that was pinned, and checked again by the rules it was stored by: the rules may be
 * stricter now, and a row that is not what its hash says is never handed out.
 */
export async function skillPayloadForAgent(vmRow: { id: string; organizationId?: string | null; role: string }, payloadId: string): Promise<SkillPayload | NotesPayload | null> {
  if (vmRow.role !== "openclaw" || !vmRow.organizationId || !(isSkillPayloadId(payloadId) || isNotesPayloadId(payloadId))) return null;
  const apply = await openStart({ id: vmRow.id, organizationId: vmRow.organizationId });
  // The skills a new agent starts with, or the skill of an install this agent is part of. Or a set of
  // notes, or a skill, this server already put on this agent, asked for again to put it back
  // (`restoreNotesOnAgent`, `restoreSkillOnAgent`): the same version, with the hash that was recorded
  // then. The agent takes it only when that hash is the one in its own record.
  const entry =
    apply?.skills.find((s) => s.versionId && payloadIdOf(s.versionId, s.kind) === payloadId) ??
    (await (await import("./skill-apply.server")).installEntryFor({ id: vmRow.id, organizationId: vmRow.organizationId }, payloadId)) ??
    (await installedEntry(vmRow.id, payloadId));
  if (!entry?.versionId) return null;
  const [row] = await db
    .select({ files: orgSkillVersion.files, hash: orgSkillVersion.hash, version: orgSkillVersion.version, skillId: orgSkillVersion.skillId, alwaysPath: orgSkillVersion.alwaysPath, kind: orgSkill.kind, name: orgSkill.name })
    .from(orgSkillVersion)
    // A skill deleted since it was recorded is not handed out.
    .innerJoin(orgSkill, and(eq(orgSkill.id, orgSkillVersion.skillId), isNull(orgSkill.deletedAt)))
    .where(and(eq(orgSkillVersion.id, entry.versionId), eq(orgSkillVersion.organizationId, vmRow.organizationId)))
    .limit(1);
  if (!row || row.hash !== entry.hash || row.kind !== (entry.kind ?? "skill")) return null;
  if (row.kind === "notes") {
    // A set of notes: text only, checked again by the rules it was stored by.
    const notes = checkNotesSet(row.files.map((f) => ({ path: f.path, executable: false, content: Buffer.from(f.content, f.encoding) })), row.alwaysPath);
    if (!notes.ok || notes.set.hash !== row.hash || row.name !== entry.name || row.files.some((f) => f.encoding !== "utf8")) {
      console.error("[notes] a stored set no longer passes the check", { version: entry.versionId, problems: notes.ok ? ["hash or name"] : notes.problems.length });
      return null;
    }
    return { kind: "notes", hash: row.hash, set: { name: entry.name, id: row.skillId, version: row.version, always: row.alwaysPath }, files: row.files.map((f) => ({ path: f.path, content: f.content })) };
  }
  const checked = checkDirectorySkill(row.files.map((f) => ({ path: f.path, executable: f.executable, content: Buffer.from(f.content, f.encoding) })));
  if (!checked.ok || checked.skill.hash !== row.hash || checked.skill.name !== entry.name) {
    console.error("[skills] a stored skill no longer passes the check", { version: entry.versionId, problems: checked.ok ? ["hash or name"] : checked.problems.length });
    return null;
  }
  return { kind: "skill", hash: row.hash, skill: { name: entry.name, id: row.skillId, version: row.version, enabled: entry.enabled !== false }, files: row.files };
}

/** The set of notes, or the skill, this server recorded as put on the agent, when `payloadId` names its version. */
async function installedEntry(vmId: string, payloadId: string): Promise<{ kind: DirectoryKind; name: string; versionId: string; hash: string; enabled?: boolean } | undefined> {
  const kind: DirectoryKind = isNotesPayloadId(payloadId) ? "notes" : "skill";
  const rows = await db.select({ name: agentSkill.name, versionId: agentSkill.versionId, hash: agentSkill.hash }).from(agentSkill).where(and(eq(agentSkill.vmId, vmId), eq(agentSkill.kind, kind), eq(agentSkill.source, "organization"), eq(agentSkill.state, "installed")));
  const row = rows.find((r) => r.versionId && payloadIdOf(r.versionId, kind) === payloadId);
  return row?.versionId ? { kind, name: row.name, versionId: row.versionId, hash: row.hash } : undefined;
}

/**
 * The new agent's word on how installing went. Taken only for the hand-out that is open for this
 * agent, and only about the skills of that hand-out. A skill with no result, or one that was not
 * the files this server named, is recorded as not installed.
 *
 * While the hand-out is open the agent may try again the same skills and report again: the latest
 * word stands. The hand-out ends when every skill is in, or when its time is up.
 */
export async function recordSkillsReport(vmRow: { id: string; organizationId?: string | null; name: string; role: string }, body: SkillsStartReport): Promise<"ok" | "ignored"> {
  if (vmRow.role !== "openclaw" || !vmRow.organizationId) return "ignored";
  // An install on an agent that already runs has its own record and its own rules.
  const { recordInstallReport } = await import("./skill-apply.server");
  const installed = await recordInstallReport(vmRow, body);
  if (installed) return installed;
  if (body.prepared) return "ignored";
  const agent = { id: vmRow.id, organizationId: vmRow.organizationId, name: vmRow.name };
  const apply = await openStart(agent);
  if (!apply || apply.id !== body.requestId) return "ignored";
  // The agent took none because its box is not new: its own reason, not a failure.
  if (body.notNew) {
    await closeStart(apply.id, agent, "not-new");
    return "ok";
  }
  const said = new Map(body.skills.map((s) => [s.payload, s]));
  // Only skills the agent gave a runner's report for. A skill with none this time (its run timed
  // out, the payload was not handed out again) says nothing new: a row that is installed stays so.
  const states = new Map<string, AgentSkillState>();
  const skills = apply.skills.map((skill) => {
    const steps = (skill.versionId ? said.get(payloadIdOf(skill.versionId, skill.kind)) : undefined)?.report?.steps ?? [];
    const step = steps.find((s) => s.kind === (skill.kind === "notes" ? "openclaw.notes" : "openclaw.skill"));
    if (step) states.set(`${skill.kind ?? "skill"}:${skill.name}`, step.status !== "ok" && step.status !== "changed" ? "failed" : step.message === "kept as it is" ? "kept" : "installed");
    // The skill's own settings steps: any that waits for an owner is said on the pages.
    const settings = steps.filter((s) => s.kind === "controlclaw.setting");
    const waiting = settings.length ? settings.some((s) => s.status !== "ok" && s.status !== "changed") : skill.settingsWaiting === true;
    const { settingsWaiting: _was, ...rest } = skill;
    return { ...rest, ...(waiting ? { settingsWaiting: true } : {}) };
  });
  await db.transaction(async (tx) => {
    await tx.update(skillApply).set({ skills, updatedAt: new Date() }).where(eq(skillApply.id, apply.id));
    // A row of a skill that was deleted meanwhile, or removed, is not brought back by a report.
    for (const [key, state] of states) await tx.update(agentSkill).set({ state, updatedAt: new Date() }).where(and(eq(agentSkill.vmId, vmRow.id), eq(agentSkill.applyId, apply.id), eq(agentSkill.kind, key.startsWith("notes:") ? "notes" : "skill"), eq(agentSkill.name, key.slice(key.indexOf(":") + 1)), inArray(agentSkill.state, ["asked", "installed", "kept", "failed"])));
  });
  // Every skill of the hand-out is in (or was deleted): nothing is left to try.
  const left = await db.select({ id: agentSkill.id }).from(agentSkill).where(and(eq(agentSkill.vmId, vmRow.id), eq(agentSkill.applyId, apply.id), inArray(agentSkill.state, ["asked", "failed"]))).limit(1);
  if (!left.length) await closeStart(apply.id, agent);
  return "ok";
}

/**
 * What this server installed on an agent, for its Skills tab: each skill's name with the hash the
 * folder should have, and every hash the skill has had (a copy that is an earlier version is not a
 * copy the agent changed).
 */
export async function directorySkillsOn(vmId: string): Promise<Record<string, { hash: string; known: string[]; settingsWaiting: boolean; deleted: boolean }>> {
  // Only what the agent said it installed. A skill it kept as it had it, or did not install, may be
  // a folder of another origin with the same name: that one is not the directory's to list or remove.
  const rows = await db.select({ name: agentSkill.name, hash: agentSkill.hash, skillId: agentSkill.skillId, applyId: agentSkill.applyId }).from(agentSkill).where(and(eq(agentSkill.vmId, vmId), eq(agentSkill.kind, "skill"), eq(agentSkill.source, "organization"), eq(agentSkill.state, "installed")));
  const ids = rows.flatMap((r) => (r.skillId ? [r.skillId] : []));
  const versions = ids.length ? await db.select({ skillId: orgSkillVersion.skillId, hash: orgSkillVersion.hash }).from(orgSkillVersion).where(inArray(orgSkillVersion.skillId, ids)) : [];
  const waiting = await settingsWaitingOf(rows.flatMap((r) => (r.applyId ? [r.applyId] : [])));
  // A skill the organization deleted since: the agent keeps its copy, and the console no longer has the files to put back.
  const live = new Set(ids.length ? (await db.select({ id: orgSkill.id }).from(orgSkill).where(and(inArray(orgSkill.id, ids), isNull(orgSkill.deletedAt)))).map((r) => r.id) : []);
  return Object.fromEntries(rows.map((r) => [r.name, { hash: r.hash, known: versions.filter((v) => v.skillId === r.skillId).map((v) => v.hash), settingsWaiting: waiting.has(`${r.applyId}:${r.name}`), deleted: !r.skillId || !live.has(r.skillId) }]));
}

/**
 * For each skill or set the console put on an agent: the version it has and the organization's
 * current one, when they differ. What an Update from the agent's page would install.
 */
export async function updatesFor(vmId: string, kind: DirectoryKind): Promise<Record<string, { skillId: string; has: number | null; latest: number }>> {
  const current = alias(orgSkillVersion, "current");
  const rows = await db
    .select({ name: agentSkill.name, skillId: orgSkill.id, versionId: agentSkill.versionId, has: orgSkillVersion.version, currentId: orgSkill.currentVersionId, latest: current.version })
    .from(agentSkill)
    .innerJoin(orgSkill, and(eq(orgSkill.id, agentSkill.skillId), isNull(orgSkill.deletedAt)))
    .innerJoin(current, eq(current.id, orgSkill.currentVersionId))
    .leftJoin(orgSkillVersion, eq(orgSkillVersion.id, agentSkill.versionId))
    .where(and(eq(agentSkill.vmId, vmId), eq(agentSkill.kind, kind), eq(agentSkill.source, "organization"), eq(agentSkill.state, "installed")));
  return Object.fromEntries(rows.filter((r) => r.versionId !== r.currentId).map((r) => [r.name, { skillId: r.skillId, has: r.has ?? null, latest: r.latest }]));
}

/** `<apply id>:<skill name>` for each skill whose ControlClaw settings were not applied. */
async function settingsWaitingOf(applyIds: string[]): Promise<Set<string>> {
  if (!applyIds.length) return new Set();
  const applies = await db.select({ id: skillApply.id, skills: skillApply.skills }).from(skillApply).where(inArray(skillApply.id, [...new Set(applyIds)]));
  return new Set(applies.flatMap((a) => a.skills.filter((s) => s.settingsWaiting).map((s) => `${a.id}:${s.name}`)));
}

/** How many agents each skill was installed on. */
export async function agentCounts(organizationId: string): Promise<Map<string, number>> {
  const rows = await db
    .select({ skillId: agentSkill.skillId, agents: count() })
    .from(agentSkill)
    .where(and(eq(agentSkill.organizationId, organizationId), eq(agentSkill.state, "installed")))
    .groupBy(agentSkill.skillId);
  return new Map(rows.flatMap((r) => (r.skillId ? [[r.skillId, r.agents] as const] : [])));
}

/** The agents one skill was installed on, with how that went. */
export async function agentsOfSkill(organizationId: string, skillId: string): Promise<Array<{ vmId: string; name: string; state: AgentSkillState; version: number | null; at: string; settingsWaiting: boolean }>> {
  const rows = await db
    .select({ vmId: vm.id, name: vm.name, state: agentSkill.state, version: orgSkillVersion.version, at: agentSkill.updatedAt, applyId: agentSkill.applyId, skill: agentSkill.name })
    .from(agentSkill)
    .innerJoin(vm, eq(vm.id, agentSkill.vmId))
    .leftJoin(orgSkillVersion, eq(orgSkillVersion.id, agentSkill.versionId))
    .where(and(eq(agentSkill.organizationId, organizationId), eq(agentSkill.skillId, skillId), ne(agentSkill.state, "removed")))
    .orderBy(vm.name)
    .limit(200);
  const waiting = await settingsWaitingOf(rows.flatMap((r) => (r.applyId ? [r.applyId] : [])));
  return rows.map(({ applyId, skill, ...r }) => ({ ...r, at: r.at.toISOString(), settingsWaiting: r.state === "installed" && waiting.has(`${applyId}:${skill}`) }));
}

/**
 * Removes from an agent a skill this server installed on it. The agent is asked with the hash this
 * server holds: when its copy is not that any more, it removes nothing and says so, and the person
 * is asked again (`evenIfChanged`).
 */
export async function removeSkillFromAgent(actor: { userId: string; organizationId: string; memberRole: string }, input: { vmId: string; name: string; evenIfChanged?: boolean }): Promise<{ removed: true } | { removed: false; changed: true }> {
  if (!hasPermission(actor.memberRole as MemberRole, "manageAgents")) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can remove a skill." });
  const agent = await db.query.vm.findFirst({ where: and(eq(vm.id, input.vmId), eq(vm.organizationId, actor.organizationId), eq(vm.role, "openclaw")) });
  if (!agent) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  const [row] = await db.select().from(agentSkill).where(and(eq(agentSkill.vmId, agent.id), eq(agentSkill.kind, "skill"), eq(agentSkill.name, input.name), eq(agentSkill.source, "organization"), eq(agentSkill.state, "installed"))).limit(1);
  // Not one the directory installed: one of ours, a template's, or the agent's own.
  if (!row) throw new ORPCError("BAD_REQUEST", { message: "Only a skill installed from your organization’s skills can be removed here." });
  if (agent.status !== "running") throw new ORPCError("CONFLICT", { message: "The agent isn’t running. Start it first." });
  let answer: unknown;
  try {
    answer = await removeVmSkill(agent, row.name, row.hash, input.evenIfChanged === true);
  } catch (err) {
    if (err instanceof VmAgentHttpError && (err.status === 401 || err.status === 404)) throw new ORPCError("BAD_REQUEST", { message: "Update this agent first: its software cannot remove a skill yet." });
    // The agent's own answer: the folder with that name is not one the directory installed (the agent replaced it with its own, or a template's is there now).
    if (err instanceof VmAgentHttpError && err.status === 409) throw new ORPCError("CONFLICT", { message: "The skill with that name on the agent isn’t the one your organization installed any more, so it wasn’t removed. Refresh the list." });
    throw new ORPCError("BAD_GATEWAY", { message: "The agent didn’t remove the skill. Try again in a moment.", cause: err });
  }
  const said = answer as { ok?: unknown; changed?: unknown } | null;
  if (said?.ok === false && said.changed === true) return { removed: false, changed: true };
  if (said?.ok !== true) throw new ORPCError("BAD_GATEWAY", { message: "The agent didn’t remove the skill. Try again in a moment." });
  // The version is no longer held for this agent.
  await db.update(agentSkill).set({ state: "removed", versionId: null, updatedAt: new Date(), byUserId: actor.userId }).where(eq(agentSkill.id, row.id));
  await emit({ type: "skill.removed", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { vmId: agent.id, name: agent.name, skill: row.name, changed: input.evenIfChanged === true } });
  return { removed: true };
}

/** The sets of shared notes this server put on an agent, for its Skills tab: each set's name with the hash it should have. */
export async function notesOn(vmId: string): Promise<Record<string, string>> {
  const rows = await db.select({ name: agentSkill.name, hash: agentSkill.hash }).from(agentSkill).where(and(eq(agentSkill.vmId, vmId), eq(agentSkill.kind, "notes"), eq(agentSkill.source, "organization"), eq(agentSkill.state, "installed")));
  return Object.fromEntries(rows.map((r) => [r.name, r.hash]));
}

type NotesActor = { userId: string; organizationId: string; memberRole: string };
async function notesAgent(actor: NotesActor, vmId: string, doing: string) {
  if (!hasPermission(actor.memberRole as MemberRole, "manageAgents")) throw new ORPCError("FORBIDDEN", { message: `Only owners and admins can ${doing}.` });
  const agent = await db.query.vm.findFirst({ where: and(eq(vm.id, vmId), eq(vm.organizationId, actor.organizationId), eq(vm.role, "openclaw")) });
  if (!agent) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  if (agent.status !== "running") throw new ORPCError("CONFLICT", { message: "The agent isn’t running. Start it first." });
  return agent;
}
const notesRowOn = async (vmId: string, name: string) => (await db.select().from(agentSkill).where(and(eq(agentSkill.vmId, vmId), eq(agentSkill.kind, "notes"), eq(agentSkill.name, name), eq(agentSkill.source, "organization"), eq(agentSkill.state, "installed"))).limit(1))[0];

/**
 * Removes a set of shared notes from an agent, by name. It only takes knowledge away, so it needs
 * no code and no hash: also a set this server did not put there (one a template carried, or one
 * that was written on the agent itself) can be removed.
 */
export async function removeNotesFromAgent(actor: NotesActor, input: { vmId: string; name: string }): Promise<{ removed: true }> {
  const agent = await notesAgent(actor, input.vmId, "remove notes");
  let answer: unknown;
  try {
    answer = await removeVmNotes(agent, input.name);
  } catch (err) {
    if (err instanceof VmAgentHttpError && (err.status === 401 || err.status === 404)) throw new ORPCError("BAD_REQUEST", { message: "Update this agent first: its software cannot remove notes yet." });
    // The notes are in the encrypted part of the agent's disk, and it is locked: trying again changes nothing.
    if (err instanceof VmAgentHttpError && err.status === 423) throw new ORPCError("BAD_REQUEST", { message: "This agent’s disk is locked, and its notes are in the locked part. Unlock the disk first." });
    throw new ORPCError("BAD_GATEWAY", { message: "The agent didn’t remove the notes. Try again in a moment.", cause: err });
  }
  if ((answer as { ok?: unknown } | null)?.ok !== true) throw new ORPCError("BAD_GATEWAY", { message: "The agent didn’t remove the notes. Try again in a moment." });
  const row = await notesRowOn(agent.id, input.name);
  // The version is no longer held for this agent.
  if (row) await db.update(agentSkill).set({ state: "removed", versionId: null, updatedAt: new Date(), byUserId: actor.userId }).where(eq(agentSkill.id, row.id));
  await emit({ type: "notes.removed", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { vmId: agent.id, name: agent.name, notes: input.name, ours: !!row } });
  return { removed: true };
}

/**
 * Puts a skill back on an agent as this server installed it, after it was changed there. No code:
 * nothing new reaches the agent. The agent takes only the version its own record of the skill
 * names, and only when the hash named here is that record's; this server hands the files out only
 * for the version it recorded as installed on that agent. A newer version is an update, with a code.
 */
export async function restoreSkillOnAgent(actor: NotesActor, input: { vmId: string; name: string }): Promise<{ restored: true }> {
  const agent = await notesAgent(actor, input.vmId, "put a skill back");
  const [row] = await db.select().from(agentSkill).where(and(eq(agentSkill.vmId, agent.id), eq(agentSkill.kind, "skill"), eq(agentSkill.name, input.name), eq(agentSkill.source, "organization"), eq(agentSkill.state, "installed"))).limit(1);
  if (!row?.versionId) throw new ORPCError("BAD_REQUEST", { message: "Only a skill installed from your organization’s skills can be put back here." });
  const [kept] = row.skillId ? await db.select({ id: orgSkill.id }).from(orgSkill).where(and(eq(orgSkill.id, row.skillId), isNull(orgSkill.deletedAt))).limit(1) : [];
  if (!kept) throw new ORPCError("CONFLICT", { message: "This skill was deleted from your organization's skills, so ControlClaw no longer has its files to put back. The agent keeps its copy; remove it from this agent if you do not want it there." });
  // An install that is open for this agent may bring another version of this skill: one thing at a time.
  if (await (await import("./skill-apply.server")).agentInInstall(actor.organizationId, agent.id)) throw new ORPCError("CONFLICT", { message: "An install is waiting on this agent. Finish or cancel it first, then put the skill back." });
  try {
    const answer = await restoreVmSkill(agent, row.name, row.hash, payloadIdOf(row.versionId, "skill"));
    if ((answer as { ok?: unknown } | null)?.ok !== true) throw new Error("no answer");
  } catch (err) {
    if (err instanceof VmAgentHttpError && (err.status === 401 || err.status === 404)) throw new ORPCError("BAD_REQUEST", { message: "Update this agent first: its software cannot put a skill back yet." });
    // The agent's own answer: its record does not name this version, or the console no longer hands it out.
    if (err instanceof VmAgentHttpError && err.status === 409) throw new ORPCError("CONFLICT", { message: "The agent refused to restore it: its record of the skill no longer matches this version, or an install is waiting on it. Install the skill again from its page, with a code." });
    throw new ORPCError("BAD_GATEWAY", { message: "The agent didn’t put the skill back. Try again in a moment.", cause: err instanceof Error ? err : undefined });
  }
  await emit({ type: "skill.restored", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { vmId: agent.id, name: agent.name, skill: row.name } });
  return { restored: true };
}

/**
 * Puts a set of shared notes back on an agent as this server sent it, after the set was changed or
 * deleted there. No code: nothing new reaches the agent. The agent takes only the version in its
 * own record of the set, and only when the hash named here is the one it recorded; this server
 * hands the files out only for a version it recorded as put on that agent.
 */
export async function restoreNotesOnAgent(actor: NotesActor, input: { vmId: string; name: string }): Promise<{ restored: true }> {
  const agent = await notesAgent(actor, input.vmId, "put notes back");
  const row = await notesRowOn(agent.id, input.name);
  if (!row?.versionId) throw new ORPCError("BAD_REQUEST", { message: "Only a set from your organization’s shared notes can be put back here." });
  try {
    const answer = await restoreVmNotes(agent, row.name, row.hash);
    if ((answer as { ok?: unknown } | null)?.ok !== true) throw new Error("no answer");
  } catch (err) {
    if (err instanceof VmAgentHttpError && (err.status === 401 || err.status === 404)) throw new ORPCError("BAD_REQUEST", { message: "Update this agent first: its software cannot put notes back yet." });
    // The agent's own answer: it has no record of being given this version (the record was deleted with the set), or the console no longer hands it out.
    if (err instanceof VmAgentHttpError && err.status === 409) throw new ORPCError("CONFLICT", { message: "The agent refused to restore it: it no longer has a record of this version, or the set was deleted from your shared notes. Remove the set from this agent." });
    throw new ORPCError("BAD_GATEWAY", { message: "The agent didn’t put the notes back. Try again in a moment.", cause: err instanceof Error ? err : undefined });
  }
  await emit({ type: "notes.restored", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { vmId: agent.id, name: agent.name, notes: row.name } });
  return { restored: true };
}
