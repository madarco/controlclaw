import { ADOPTED_SKILLS_LINE } from "@/app/(vm)/lib/adopted";
import "server-only";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { cuid, db } from "@/lib/db";
import { agentSkill, orgSkill, orgSkillVersion, skillApply, type DirectoryKind, type SkillInstallAgentState, type SkillInstallProgress, type SkillInstallWhy } from "@/lib/db/schema/skills";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import type { MemberRole } from "@/lib/permissions";
import { findOrgMitmBox, type FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";
import { APPLY_CODE_MAX_AGENTS, applyCodeFirewall, applyCodeHow, confirmApplyCode, forgetApplyCode, proposeApplyCode } from "@/app/(templates)/lib/apply-code.server";
import { grantConfirmedEvent, issueApplyGrant, mayApply, type DbTx } from "@/app/(templates)/lib/apply-grant.server";
import { isSettingTool } from "@/app/(templates)/lib/setting-tools.server";
import { pokeAgent } from "@/app/(templates)/lib/template-apply.server";
import type { SkillsStartReport } from "./skill-installs.schema";
import type { SkillAgentsView, SkillInstallView } from "./skill-apply.schema";
import { payloadIdOf, removeNotesFromAgent, removeSkillFromAgent } from "./skill-installs.server";

/**
 * A skill of the directory on agents that already run (docs/features/skills.md, "Install on
 * agents"): picking agents on the skill's page, one confirmation code for the list, each agent's
 * result.
 *
 * Installing on a running agent is an apply and takes the apply's code. The agent enforces it: it
 * installs only with a ticket its firewall gives after the right code. So nothing here installs
 * anything. This file asks each agent to prepare the skill (fetch it, check it, describe it to the
 * firewall), asks the firewall to send one code for the agents that are ready, passes on the code a
 * person typed, and records what each agent reports. A console that skipped the code would only
 * have agents holding files they do not install.
 *
 * The record is `skill_apply` (kind `install`), with its progress in `install`. `agent_skill` is
 * written only when an agent reports the skill installed: an install that is cancelled or fails
 * leaves what was recorded for that agent as it was.
 *
 * Removing takes something away and takes no code (owner decision of 12 October).
 */

type Actor = { userId: string; organizationId: string; memberRole: MemberRole };

/** What an agent's software reports when it installs a skill only with its firewall's ticket. */
export const INSTALL_FEATURE = "skills_apply";
/** The same for a set of shared notes: an agent and a firewall each say it on their own. */
export const NOTES_INSTALL_FEATURE = "notes_apply";
/** Whether an agent's software takes this kind with a ticket. */
const takes = (features: string[] | undefined, kind: DirectoryKind) => (kind === "notes" ? !!features?.includes(NOTES_INSTALL_FEATURE) : !!features?.includes(INSTALL_FEATURE));
/** How a skill or a set of notes is named in a sentence. */
const nounOf = (kind: DirectoryKind) => (kind === "notes" ? "notes" : "skill");
/** How long agents have to prepare before the code is asked for the ones that are ready. */
export const PREPARE_MS = 3 * 60_000;
/** How long an agent has to report after its ticket. */
export const INSTALL_MS = 20 * 60_000;
/** How long the settings steps of a skill stay confirmed for an install. */
const GRANT_MINUTES = 60;

const iso = (now: Date) => now.toISOString();

function mustManage(actor: Pick<Actor, "memberRole">): void {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can install a skill on agents." });
}

type ApplyRow = typeof skillApply.$inferSelect;
const live = (organizationId: string) => and(eq(skillApply.organizationId, organizationId), eq(skillApply.kind, "install"), eq(skillApply.status, "live"));

/** One agent's place in an install, written by itself so two agents answering together both count. */
async function setAgent(applyId: string, vmId: string, state: SkillInstallAgentState, now: Date, why?: SkillInstallWhy, changed = false): Promise<void> {
  const value = JSON.stringify({ state, at: iso(now), ...(why ? { why } : {}), ...(changed ? { changed: true } : {}) });
  await db
    .update(skillApply)
    .set({ install: sql`jsonb_set(${skillApply.install}, ${`{agents,${vmId}}`}::text[], ${value}::jsonb)`, updatedAt: now })
    .where(eq(skillApply.id, applyId));
}

/** Changes the install's phase only from the phase it is expected to be in: a step is taken once. */
async function step(applyId: string, from: SkillInstallProgress["phase"][], fields: Partial<SkillInstallProgress>, now: Date, status?: ApplyRow["status"], q: DbTx | typeof db = db): Promise<ApplyRow | null> {
  const [row] = await q
    .update(skillApply)
    .set({ install: sql`${skillApply.install} || ${JSON.stringify(fields)}::jsonb`, updatedAt: now, ...(status ? { status, ...(status === "cancelled" ? { cancelledAt: now } : {}) } : {}) })
    .where(and(eq(skillApply.id, applyId), eq(skillApply.status, "live"), inArray(sql`${skillApply.install}->>'phase'`, from)))
    .returning();
  return row ?? null;
}

const inState = (row: ApplyRow, ...states: SkillInstallAgentState[]) => Object.entries(row.install?.agents ?? {}).filter(([, a]) => states.includes(a.state)).map(([vmId]) => vmId);

async function pokeAll(organizationId: string, vmIds: string[]): Promise<void> {
  if (!vmIds.length) return;
  const agents = await db.select().from(vm).where(and(eq(vm.organizationId, organizationId), inArray(vm.id, vmIds)));
  await Promise.all(agents.map((a) => pokeAgent(a)));
}

/**
 * Moves an install on when its agents allow it: the code is asked for once nobody is still
 * preparing, and the install is over once nobody is still installing.
 */
async function advance(applyId: string, now: Date): Promise<void> {
  const [row] = await db.select().from(skillApply).where(eq(skillApply.id, applyId)).limit(1);
  if (!row?.install || row.status !== "live") return;
  if (row.install.phase === "preparing" && !inState(row, "asked").length) {
    const ready = inState(row, "prepared");
    if (!ready.length) {
      await step(row.id, ["preparing"], { phase: "failed", error: "None of the agents could get the skill ready. Nothing was installed." }, now, "done");
      return;
    }
    // An agent whose own changes would be overwritten takes only a ticket made for that, from a
    // firewall that says so in its message. Through one that cannot, it would only be refused: said now.
    const edited = ready.filter((vmId) => row.install?.agents[vmId]?.changed === true);
    if (edited.length) {
      const box = await findOrgMitmBox(row.organizationId).catch(() => null);
      if (box?.updateState?.applyOverwrite !== true) {
        const kind = row.skills[0]?.kind ?? "skill";
        await step(row.id, ["preparing"], { phase: "failed", error: `Update your firewall first, on the Firewall page. ${edited.length === 1 ? "an agent" : `${edited.length} agents`} changed ${edited.length === 1 ? "its" : "their"} copy of ${kind === "notes" ? "these notes" : "this skill"}. Your firewall’s software cannot say in its message that those changes would be overwritten. Nothing was installed.` }, now, "done");
        return;
      }
    }
    // Taken once: two agents that answer together must not ask for two codes.
    const taken = await step(row.id, ["preparing"], { phase: "sending" }, now);
    if (!taken) return;
    try {
      await proposeApplyCode({ organizationId: row.organizationId, userId: row.createdByUserId ?? "", changeId: row.id, agents: ready.map((vmId) => ({ vmId, ref: row.id })), now });
    } catch (error) {
      await step(row.id, ["sending"], { phase: "failed", error: error instanceof ORPCError ? error.message : "Your firewall couldn’t be asked to send the code." }, now, "done");
    }
    return;
  }
  if (row.install.phase === "installing" && !inState(row, "installing").length) await step(row.id, ["installing"], { phase: "done" }, now, "done");
}

/** Brings an install up to the time: agents that never answered, a code that ran out, a report that never came. */
async function settle(row: ApplyRow, now: Date): Promise<void> {
  const p = row.install;
  if (!p || row.status !== "live") return;
  if (p.phase === "preparing" && now.getTime() - row.createdAt.getTime() > PREPARE_MS) {
    for (const vmId of inState(row, "asked")) await setAgent(row.id, vmId, "no-answer", now);
    await advance(row.id, now);
  } else if ((p.phase === "awaiting_code" || p.phase === "checking") && p.expiresAt && Date.parse(p.expiresAt) < now.getTime() - 15_000) {
    await step(row.id, ["awaiting_code", "checking"], { phase: "failed", error: "The code expired. Nothing was installed." }, now, "done");
  } else if (p.phase === "sending" && now.getTime() - row.updatedAt.getTime() > 2 * 60_000) {
    await step(row.id, ["sending"], { phase: "failed", error: "Your firewall didn’t respond. Nothing was installed." }, now, "done");
  } else if (p.phase === "installing" && now.getTime() - row.updatedAt.getTime() > INSTALL_MS) {
    for (const vmId of inState(row, "installing")) await setAgent(row.id, vmId, "failed", now, "no-report");
    await advance(row.id, now);
  }
}

/**
 * Brings every open install of an organization up to the time. Called wherever an open install
 * would be in the way or would be read: nobody has to keep a skill's page open for an install whose
 * agent never reported to end.
 */
async function settleAll(organizationId: string, now: Date): Promise<void> {
  const rows = await db.select().from(skillApply).where(live(organizationId)).limit(50);
  for (const row of rows) await settle(row, now);
}

const FIREWALL_OLD: Record<DirectoryKind, string> = {
  skill: "Update your firewall first, on the Firewall page. Its software can’t yet send the code for installing a skill on running agents.",
  notes: "Update your firewall first, on the Firewall page. Its software can’t yet send the code for adding shared notes to running agents.",
};
const firewallCan = (box: { updateState?: { skillsApply?: boolean; notesApply?: boolean } | null }, kind: DirectoryKind) => (kind === "notes" ? box.updateState?.notesApply : box.updateState?.skillsApply) === true;

/** As `applyCodeHow`, for a skill or a set of notes: a firewall that sends a template's code and not this one is an old one here. */
async function skillCodeHow(organizationId: string, kind: DirectoryKind, now: Date) {
  const how = await applyCodeHow(organizationId, now);
  if (how === "firewall-off" || how === "firewall-old") return how;
  const box = await findOrgMitmBox(organizationId);
  return box && firewallCan(box, kind) ? how : ("firewall-old" as const);
}

/** Whether an install is open that this agent still has something to do in. */
export async function agentInInstall(organizationId: string, vmId: string): Promise<boolean> {
  return (await openFor(organizationId, vmId)).some((r) => r.status === "live");
}

/** The installs of this organization that are open and name this agent, oldest first. */
/** As long as an agent keeps a ticket (`TEMPLATE_TICKET_MS` on the agent). */
const TICKET_MS = 30 * 60_000;

/**
 * Whether an agent still has something to do in an install: it was asked, it is ready, it is
 * installing. Or the firewall tried to hand it a ticket and heard no yes: the ticket may have
 * arrived all the same (a call that timed out), so for as long as a ticket lasts the agent is still
 * handed the install and its files, and installs if it holds one. Without a ticket it does nothing.
 */
function inPlay(row: ApplyRow, vmId: string, now: Date): boolean {
  const a = row.install?.agents[vmId];
  if (!a) return false;
  if (a.state === "asked" || a.state === "prepared" || a.state === "installing") return row.status === "live";
  return a.state === "failed" && a.why === "refused" && now.getTime() - Date.parse(a.at) < TICKET_MS;
}

async function openFor(organizationId: string, vmId: string, now = new Date()) {
  const rows = await db
    .select()
    .from(skillApply)
    .where(and(eq(skillApply.organizationId, organizationId), eq(skillApply.kind, "install"), inArray(skillApply.status, ["live", "done"]), sql`${skillApply.vmIds} ? ${vmId}`, sql`(${skillApply.status} = 'live' or ${skillApply.updatedAt} > ${new Date(now.getTime() - 2 * TICKET_MS).toISOString()}::timestamptz)`))
    .orderBy(skillApply.createdAt)
    .limit(10);
  // What the agent is really part of comes first; an install it may only still hold a ticket for comes after.
  const mine = rows.filter((r) => inPlay(r, vmId, now));
  return [...mine.filter((r) => r.install?.agents[vmId]?.state !== "failed"), ...mine.filter((r) => r.install?.agents[vmId]?.state === "failed")];
}

/**
 * Starts an install of a skill's current version on running agents. Asks each agent to prepare it;
 * the code is asked for when they have answered.
 */
export async function startSkillInstall(actor: Actor, input: { skillId: string; vmIds: string[]; leaveOthers?: boolean; /** Install only if the current version still has this hash: what a person was shown before they said yes. */ expectHash?: string }, now = new Date()): Promise<{ applyId: string }> {
  mustManage(actor);
  const vmIds = [...new Set(input.vmIds)];
  if (!vmIds.length) throw new ORPCError("BAD_REQUEST", { message: "Choose at least one agent." });
  if (vmIds.length > APPLY_CODE_MAX_AGENTS) throw new ORPCError("BAD_REQUEST", { message: `One code covers at most ${APPLY_CODE_MAX_AGENTS} agents. Install on the rest afterwards.` });
  const [skill] = await db
    .select({ id: orgSkill.id, kind: orgSkill.kind, name: orgSkill.name, versionId: orgSkillVersion.id, version: orgSkillVersion.version, hash: orgSkillVersion.hash, setup: orgSkillVersion.setup })
    .from(orgSkill)
    .innerJoin(orgSkillVersion, eq(orgSkillVersion.id, orgSkill.currentVersionId))
    .where(and(eq(orgSkill.id, input.skillId), eq(orgSkill.organizationId, actor.organizationId), isNull(orgSkill.deletedAt)))
    .limit(1);
  if (!skill) throw new ORPCError("NOT_FOUND", { message: "That skill isn’t in your organization’s directory any more." });
  // Everything below installs the version read just above, so this is the one that is compared.
  if (input.expectHash && skill.hash !== input.expectHash) throw new ORPCError("CONFLICT", { message: "It changed after the agent asked for it, so nothing was installed. The agent can ask again." });
  const agents = await db.select().from(vm).where(and(eq(vm.organizationId, actor.organizationId), eq(vm.role, "openclaw"), inArray(vm.id, vmIds)));
  if (agents.length !== vmIds.length) throw new ORPCError("NOT_FOUND", { message: "One of those agents isn’t in your organization." });
  // An agent the organization runs has no template runner, which installing from the directory needs.
  const adopted = agents.filter((a) => a.provider === "adopted");
  if (adopted.length) throw new ORPCError("BAD_REQUEST", { message: `${adopted.map((a) => a.name).join(", ")}: ${ADOPTED_SKILLS_LINE}` });
  const stopped = agents.filter((a) => a.status !== "running");
  if (stopped.length) throw new ORPCError("BAD_REQUEST", { message: `${stopped.map((a) => a.name).join(", ")} ${stopped.length === 1 ? "is" : "are"} not running. Start ${stopped.length === 1 ? "it" : "them"} first, or leave ${stopped.length === 1 ? "it" : "them"} out.` });
  const old = agents.filter((a) => !takes(a.software?.features, skill.kind));
  if (old.length) throw new ORPCError("BAD_REQUEST", { message: `Update ${old.map((a) => a.name).join(", ")} first: ${old.length === 1 ? "its" : "their"} software cannot install ${skill.kind === "notes" ? "shared notes" : "a skill"} with a confirmation code yet.` });
  // The agents take a ticket from the firewall and nothing else: a firewall that cannot give one is said now.
  const firewall = await applyCodeFirewall(actor.organizationId, now);
  if (!firewallCan(firewall, skill.kind)) throw new ORPCError("BAD_REQUEST", { message: FIREWALL_OLD[skill.kind] });

  await settleAll(actor.organizationId, now);
  const settings = (skill.setup?.steps ?? []).filter((s) => isSettingTool(s.spec.tool));
  const applyId = cuid();
  const ended: ApplyRow[] = [];
  let granted: ReturnType<typeof grantConfirmedEvent> | null = null;
  // One step for the organization, under its lock: the check, the end of an earlier install of this
  // skill, the confirmation of its settings and the insert. Two starts at the same moment must not
  // both find the agent free, and a start that is refused must not have ended or confirmed anything.
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${actor.organizationId}, 137))`);
    const open = await tx.select().from(skillApply).where(live(actor.organizationId));
    // An earlier install of this same skill that has not handed out tickets yet ends here; anything
    // else an agent is still part of is in the way. An agent holds one thing at a time while it
    // waits for a code: a second would drop the first's files and fail its code for every agent.
    const replaced = open.filter((o) => o.skills[0]?.skillId === skill.id && ["preparing", "sending", "awaiting_code", "checking"].includes(o.install?.phase ?? ""));
    // Started from one agent's page: an install somebody has open for other agents is theirs, and its code must keep working.
    if (input.leaveOthers && replaced.some((o) => o.vmIds.some((id) => !vmIds.includes(id)))) {
      throw new ORPCError("CONFLICT", { message: `An install of this ${nounOf(skill.kind) === "notes" ? "set" : "skill"} on other agents is waiting for its code. Finish or cancel it on its page, then update this agent.` });
    }
    const busy = new Set(open.filter((o) => !replaced.includes(o)).flatMap((o) => o.vmIds.filter((id) => inPlay(o, id, now))));
    const taken = agents.filter((a) => busy.has(a.id)).map((a) => a.name);
    if (taken.length) throw new ORPCError("CONFLICT", { message: `${taken.join(", ")} ${taken.length === 1 ? "is" : "are"} in another install that is not over yet. Wait for it, or leave ${taken.length === 1 ? "it" : "them"} out.` });
    // An earlier one that went on to hand out its tickets in this very moment is not ended: its agents are in the way after all.
    for (const e of replaced) {
      // Ended in this transaction: if the start fails after this, the earlier install is as it was.
      if (await step(e.id, ["preparing", "sending", "awaiting_code", "checking"], { phase: "cancelled" }, now, "cancelled", tx)) {
        ended.push(e);
        continue;
      }
      const still = agents.filter((a) => e.vmIds.includes(a.id)).map((a) => a.name);
      if (still.length) throw new ORPCError("CONFLICT", { message: `${still.join(", ")} ${still.length === 1 ? "is" : "are"} in another install that is not over yet. Wait for it, or leave ${still.length === 1 ? "it" : "them"} out.` });
    }
    // The skill's own settings steps: one confirmation for these agents, named by the payload each runs it as.
    let grantId: string | null = null;
    if (settings.length) {
      const label = `the setup of the skill ${skill.name}`;
      // In a savepoint: settings that cannot be confirmed leave the install to go on without them, as before.
      grantId = await tx
        .transaction((inner) => issueApplyGrant(actor, { templateName: payloadIdOf(skill.versionId, skill.kind), vmIds, steps: settings.map((s) => ({ stepId: s.id, tool: s.spec.tool, values: s.spec.values })) }, { minutes: GRANT_MINUTES, label, now, tx: inner }))
        .then((g) => g.grantId)
        .catch(() => null);
      if (grantId) granted = grantConfirmedEvent(actor, { grantId, template: payloadIdOf(skill.versionId, skill.kind), label, agents: vmIds.length, steps: settings.length });
    }
    await tx.insert(skillApply).values({
    id: applyId,
    organizationId: actor.organizationId,
    kind: "install",
    payloadHash: skill.hash,
    skills: [{ ...(skill.kind === "notes" ? { kind: "notes" as const } : {}), name: skill.name, skillId: skill.id, versionId: skill.versionId, hash: skill.hash, enabled: true, grantId, ...(settings.length && !grantId ? { settingsWaiting: true } : {}) }],
    vmIds,
    createdByUserId: actor.userId,
    status: "live",
    install: { phase: "preparing", agents: Object.fromEntries(vmIds.map((id) => [id, { state: "asked" as const, at: iso(now) }])) },
    createdAt: now,
    updatedAt: now,
    });
  });
  // Committed. What follows is told to others: the firewall drops the code of an install that was ended, Activity hears of the grant.
  for (const e of ended) {
    const first = e.vmIds[0];
    if (first) await forgetApplyCode(e.organizationId, first, { id: e.id, status: "awaiting_code" }, actor.userId);
  }
  if (granted) await emit(granted).catch(() => undefined);
  await Promise.all(agents.map((a) => pokeAgent(a)));
  return { applyId };
}

/** Ends an install that has not handed out tickets. False when it had moved on and was not ended. */
async function cancelInstall(row: ApplyRow, userId: string | null, now: Date): Promise<boolean> {
  const cancelled = await step(row.id, ["preparing", "sending", "awaiting_code", "checking"], { phase: "cancelled" }, now, "cancelled");
  if (!cancelled) return false;
  const first = row.vmIds[0];
  if (first) await forgetApplyCode(row.organizationId, first, { id: row.id, status: "awaiting_code" }, userId);
  return true;
}

/** Cancel in the dialog: the code is dropped on both sides. An install whose tickets are out cannot be called back. */
export async function cancelSkillInstall(actor: Actor, input: { applyId: string }, now = new Date()): Promise<void> {
  mustManage(actor);
  const [row] = await db.select().from(skillApply).where(and(live(actor.organizationId), eq(skillApply.id, input.applyId))).limit(1);
  if (!row) return;
  if (row.install?.phase === "installing") throw new ORPCError("CONFLICT", { message: "The agents are installing it already." });
  await cancelInstall(row, actor.userId, now);
}

/** The code a person typed, on its way to the firewall, which is the one that checks it. */
export async function confirmSkillInstall(actor: Actor, input: { applyId: string; code: string }, now = new Date()): Promise<void> {
  mustManage(actor);
  const [row] = await db.select().from(skillApply).where(and(live(actor.organizationId), eq(skillApply.id, input.applyId))).limit(1);
  if (!row?.install || row.install.phase !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "No code is waiting for this install. Start it again." });
  const first = inState(row, "prepared")[0];
  if (!first) throw new ORPCError("BAD_REQUEST", { message: "No agent is waiting for this install any more." });
  const taken = await step(row.id, ["awaiting_code"], { phase: "checking" }, now);
  if (!taken) throw new ORPCError("CONFLICT", { message: "Your code is already being checked. Give it a moment." });
  try {
    await confirmApplyCode({ organizationId: actor.organizationId, userId: actor.userId, changeId: row.id, vmId: first, code: input.code, now });
  } catch (error) {
    await step(row.id, ["checking"], { phase: "awaiting_code" }, now);
    throw error;
  }
}

/** The firewall's answer to `apply.propose` or `apply.confirm` for an install. Not one of ours: nothing happens. */
export async function onSkillApplyCommandResult(box: { id: string; organizationId: string }, row: FirewallCommandRow, now = new Date()): Promise<void> {
  if (row.action !== "apply.propose" && row.action !== "apply.confirm") return;
  const changeId = typeof row.payload.changeId === "string" ? row.payload.changeId : null;
  if (!changeId) return;
  const [apply] = await db.select().from(skillApply).where(and(live(box.organizationId), eq(skillApply.id, changeId))).limit(1);
  if (!apply?.install) return;
  const result = (row.result ?? {}) as { status?: string; message?: string; data?: Record<string, unknown> };
  const data = result.data ?? {};
  const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : null);
  const tickets = async (noCode: boolean) => {
    // The firewall says which agents it handed a ticket; only those are installing.
    const given = Array.isArray(data.vmIds) ? data.vmIds.filter((v): v is string => typeof v === "string") : inState(apply, "prepared");
    const moved = await step(apply.id, ["sending", "awaiting_code", "checking"], { phase: "installing", ...(noCode ? { noCode: true } : {}), expiresAt: null }, now);
    if (!moved) return;
    // Read again: an agent that already reported its result (it held its ticket before this answer came) keeps it.
    const [fresh] = await db.select().from(skillApply).where(eq(skillApply.id, apply.id)).limit(1);
    for (const vmId of inState(fresh ?? apply, "prepared")) await setAgent(apply.id, vmId, given.includes(vmId) ? "installing" : "failed", now, given.includes(vmId) ? undefined : "refused");
    await pokeAll(apply.organizationId, given);
    await advance(apply.id, now);
  };
  // A skill is what was asked: a firewall that confirmed something else for this change is not believed.
  if (result.status === "awaiting_code" || result.status === "applied") {
    const asked = apply.skills[0]?.kind ?? "skill";
    if (data.kind !== undefined && data.kind !== asked) {
      await step(apply.id, ["sending", "awaiting_code", "checking"], { phase: "failed", error: `Your firewall answered about something other than ${asked === "notes" ? "these notes" : "this skill"}. Nothing was installed.` }, now, "done");
      return;
    }
    if (typeof data.hash === "string" && data.hash !== apply.payloadHash) {
      await step(apply.id, ["sending", "awaiting_code", "checking"], { phase: "failed", error: "The agents have different files from this version of the skill. Nothing was installed." }, now, "done");
      return;
    }
  }
  if (row.action === "apply.propose") {
    if (result.status === "awaiting_code") {
      await step(apply.id, ["sending"], { phase: "awaiting_code", summary: text(data.summary, 2000), sentVia: text(data.sentVia, 120), expiresAt: text(data.expiresAt, 40), attemptsLeft: typeof data.attemptsLeft === "number" ? data.attemptsLeft : null }, now);
      return;
    }
    if (result.status === "applied" && data.tofu === true) return tickets(true);
    await step(apply.id, ["sending"], { phase: "failed", error: text(result.message, 400) ?? "Your firewall couldn’t send the code. Nothing was installed." }, now, "done");
    return;
  }
  if (result.status === "applied") return tickets(false);
  if (result.status === "invalid_code") {
    const left = typeof data.attemptsLeft === "number" ? data.attemptsLeft : 0;
    if (left > 0) await step(apply.id, ["checking", "awaiting_code"], { phase: "awaiting_code", attemptsLeft: left }, now);
    else await step(apply.id, ["checking", "awaiting_code"], { phase: "failed", error: "Too many wrong codes. Nothing was installed. Start the install again for a new code." }, now, "done");
    return;
  }
  await step(apply.id, ["checking", "awaiting_code"], { phase: "failed", error: result.status === "expired" ? "The code expired. Nothing was installed." : (text(result.message, 400) ?? "Your firewall didn’t confirm the install.") }, now, "done");
}

/** What a running agent is asked to do on its next poll: prepare this skill, or install it once it holds a ticket. */
export async function skillInstallFor(vmRow: { id: string; organizationId?: string | null; role: string; software?: { features?: string[] } | null }): Promise<{ id: string; payload: string; hash: string; runId: string | null } | null> {
  const features = vmRow.software?.features ?? [];
  if (vmRow.role !== "openclaw" || !vmRow.organizationId || !(features.includes(INSTALL_FEATURE) || features.includes(NOTES_INSTALL_FEATURE))) return null;
  // The oldest one this agent is still part of. `startSkillInstall` keeps an agent out of two at once.
  let [row] = await openFor(vmRow.organizationId, vmRow.id);
  if (row) {
    // An install nobody is looking at ends when its time is up, here, where it would otherwise be handed out for ever.
    await settle(row, new Date());
    [row] = await openFor(vmRow.organizationId, vmRow.id);
  }
  const skill = row?.skills[0];
  // Asked only of software that says it takes this kind with a ticket.
  if (!row || !skill?.versionId || !takes(features, skill.kind ?? "skill")) return null;
  return { id: row.id, payload: payloadIdOf(skill.versionId, skill.kind), hash: skill.hash, runId: skill.grantId ?? null };
}

/** The skill of an open install this agent is part of, for the route that hands out its files. */
export async function installEntryFor(vmRow: { id: string; organizationId: string }, payloadId: string) {
  for (const row of await openFor(vmRow.organizationId, vmRow.id)) {
    const entry = row.skills.find((s) => s.versionId && payloadIdOf(s.versionId, s.kind) === payloadId);
    if (entry) return entry;
  }
  return null;
}

/**
 * An agent's report about an install: it is ready, it could not get ready, or it installed. Null
 * when the report is not about an install (the skills a new agent starts with have their own path).
 */
export async function recordInstallReport(vmRow: { id: string; organizationId?: string | null; name: string; role: string }, body: SkillsStartReport & { prepared?: boolean }, now = new Date()): Promise<"ok" | "ignored" | null> {
  if (vmRow.role !== "openclaw" || !vmRow.organizationId) return null;
  // Also an install that is over: an agent whose ticket reached it while the firewall heard nothing back
  // (a call that timed out) is held as "did not take the confirmation", and installs all the same.
  const [row] = await db
    .select()
    .from(skillApply)
    .where(and(eq(skillApply.organizationId, vmRow.organizationId), eq(skillApply.kind, "install"), inArray(skillApply.status, ["live", "done"]), eq(skillApply.id, body.requestId), sql`${skillApply.vmIds} ? ${vmRow.id}`))
    .limit(1);
  if (!row?.install) return null;
  const mine = row.install.agents[vmRow.id]?.state;
  const sentTicket = mine === "failed" && row.install.agents[vmRow.id]?.why === "refused";
  if (row.status !== "live" && !sentTicket) return "ignored";
  const skill = row.skills[0];
  if (!skill?.versionId) return "ignored";
  if (body.prepared) {
    if (mine !== "asked" || row.install.phase !== "preparing") return "ignored";
    // `changed`: the agent's own copy is not what it was given, and the install would overwrite it.
    await setAgent(row.id, vmRow.id, "prepared", now, undefined, body.changed === true);
    await advance(row.id, now);
    return "ok";
  }
  const kind: DirectoryKind = skill.kind ?? "skill";
  const said = body.skills.find((s) => s.payload === payloadIdOf(skill.versionId as string, kind));
  if (!said) return "ignored";
  if (said.missing || said.broken) {
    // Could not get it ready, or the files were not the named ones when it came to installing.
    if (mine !== "asked" && mine !== "installing") return "ignored";
    await setAgent(row.id, vmRow.id, "failed", now, said.missing ? "missing" : said.locked ? "locked" : "broken");
    await advance(row.id, now);
    return "ok";
  }
  // A result of installing counts from an agent that was handed a ticket. The firewall hands the
  // tickets out before this server hears the code was right, so an agent that is still "prepared"
  // while a code is waiting or being checked may already hold its ticket: its result counts too.
  // An agent cannot install without one, and its own word is only about its own row.
  // And an agent the firewall tried to hand a ticket and heard no yes from: it cannot install without
  // one, so its report that it did means the ticket arrived.
  const ticketed = mine === "installing" || sentTicket || (mine === "prepared" && ["awaiting_code", "checking", "installing"].includes(row.install.phase));
  if (!ticketed) return "ignored";
  const steps = said.report?.steps ?? [];
  const own = steps.find((s) => s.kind === (kind === "notes" ? "openclaw.notes" : "openclaw.skill"));
  const ok = !!own && (own.status === "ok" || own.status === "changed");
  const state: SkillInstallAgentState = !ok ? "failed" : own?.message === "kept as it is" ? "kept" : "installed";
  await setAgent(row.id, vmRow.id, state, now, ok ? undefined : "install");
  // "Kept": the agent has a folder of that name that is not this version and was not replaced (its
  // own skill, or a copy it changed and whose overwrite was not confirmed). Nothing new is on the
  // agent, so what the console holds for it stays as it was.
  if (ok && state !== "kept") {
    // What the console now expects on this agent: written here and only here.
    await db
      .insert(agentSkill)
      .values({ id: cuid(), organizationId: vmRow.organizationId, vmId: vmRow.id, kind, name: skill.name, source: "organization", skillId: skill.skillId, versionId: skill.versionId, hash: skill.hash, state: "installed", applyId: row.id, byUserId: row.createdByUserId })
      .onConflictDoUpdate({ target: [agentSkill.vmId, agentSkill.kind, agentSkill.name], set: { source: "organization", skillId: skill.skillId, versionId: skill.versionId, hash: skill.hash, state: "installed", applyId: row.id, byUserId: row.createdByUserId, updatedAt: now } });
    const settings = steps.filter((s) => s.kind === "controlclaw.setting");
    if (settings.some((s) => s.status !== "ok" && s.status !== "changed")) await db.update(skillApply).set({ skills: row.skills.map((s) => ({ ...s, settingsWaiting: true })) }).where(eq(skillApply.id, row.id));
    await emit({ type: "skill.installed", organizationId: vmRow.organizationId, actorUserId: row.createdByUserId, payload: { vmId: vmRow.id, name: vmRow.name, skill: skill.name, ...(kind === "notes" ? { notes: true } : {}), noCode: row.install.noCode === true } }).catch(() => undefined);
  }
  await advance(row.id, now);
  return "ok";
}

const WHY: Record<SkillInstallWhy, string> = {
  missing: "ControlClaw no longer has this version of the skill",
  broken: "the agent’s check of the files didn’t pass",
  locked: "this agent’s disk is locked, and its notes are in the locked part. Open the disk first",
  install: "the agent couldn’t install it",
  refused: "the agent didn’t take the confirmation",
  "no-report": "the agent didn’t report back",
};

function installView(row: ApplyRow, names: Map<string, string>, version: number | null): SkillInstallView {
  const p = row.install as SkillInstallProgress;
  return {
    id: row.id,
    phase: p.phase,
    error: p.error ?? null,
    summary: p.summary ?? null,
    sentVia: p.sentVia ?? null,
    expiresAt: p.expiresAt ?? null,
    attemptsLeft: p.attemptsLeft ?? null,
    noCode: p.noCode === true,
    version,
    at: row.createdAt.toISOString(),
    agents: Object.entries(p.agents)
      .map(([vmId, a]) => ({ vmId, name: names.get(vmId) ?? "an agent that was deleted", state: a.state, why: a.why ? WHY[a.why] : a.changed && (a.state === "prepared" || a.state === "installing") ? "its own changes will be overwritten" : null }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** The skill's page: every agent of the organization with what it has of this skill, and the install that is open or last ended. */
export async function skillAgentsView(organizationId: string, memberRole: MemberRole | null | undefined, skillId: string, now = new Date()): Promise<SkillAgentsView> {
  const [skill] = await db
    .select({ id: orgSkill.id, kind: orgSkill.kind, name: orgSkill.name, origin: orgSkill.origin, versionId: orgSkill.currentVersionId, hash: orgSkillVersion.hash, version: orgSkillVersion.version })
    .from(orgSkill)
    .innerJoin(orgSkillVersion, eq(orgSkillVersion.id, orgSkill.currentVersionId))
    .where(and(eq(orgSkill.id, skillId), eq(orgSkill.organizationId, organizationId), isNull(orgSkill.deletedAt)))
    .limit(1);
  if (!skill) throw new ORPCError("NOT_FOUND");
  const canManage = !!memberRole && mayApply(memberRole);
  const agents = await db
    .select({ id: vm.id, name: vm.name, status: vm.status, software: vm.software, displayName: sql<string | null>`${vmConfig.metadata}->>'displayName'` })
    .from(vm)
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")))
    .orderBy(vm.name)
    .limit(500);
  const have = await db
    .select({ vmId: agentSkill.vmId, hash: agentSkill.hash, state: agentSkill.state, version: orgSkillVersion.version })
    .from(agentSkill)
    .leftJoin(orgSkillVersion, eq(orgSkillVersion.id, agentSkill.versionId))
    .where(and(eq(agentSkill.organizationId, organizationId), eq(agentSkill.skillId, skillId), eq(agentSkill.kind, skill.kind)));
  const byVm = new Map(have.map((h) => [h.vmId, h]));
  // The newest install of this skill: open, or the last one that ended (its results stay on the page).
  let [latest] = await db
    .select()
    .from(skillApply)
    .where(and(eq(skillApply.organizationId, organizationId), eq(skillApply.kind, "install"), sql`${skillApply.skills}->0->>'skillId' = ${skillId}`))
    .orderBy(sql`${skillApply.createdAt} desc`)
    .limit(1);
  // Bringing it up to the time writes, and can ask the firewall for the code: only for someone who may
  // install. A member reads the row as it is; the agents' own asks keep it moving.
  if (latest?.status === "live" && canManage) {
    await settle(latest, now);
    [latest] = await db.select().from(skillApply).where(eq(skillApply.id, latest.id)).limit(1);
  }
  const names = new Map(agents.map((a) => [a.id, a.displayName || a.name]));
  const installVersion = latest?.skills[0]?.versionId
    ? ((await db.select({ version: orgSkillVersion.version }).from(orgSkillVersion).where(eq(orgSkillVersion.id, latest.skills[0].versionId)).limit(1))[0]?.version ?? null)
    : null;
  return {
    canManage,
    kind: skill.kind,
    version: skill.version,
    imported: skill.origin === "import",
    codeHow: canManage ? await skillCodeHow(organizationId, skill.kind, now) : null,
    agents: agents.map((a) => {
      const h = byVm.get(a.id);
      const has = h?.state === "installed" ? (h.hash === skill.hash ? ("this" as const) : ("older" as const)) : ("none" as const);
      const can = has === "this" ? ("has-it" as const) : a.status !== "running" ? ("not-running" as const) : !takes(a.software?.features, skill.kind) ? ("old-software" as const) : ("ok" as const);
      return { vmId: a.id, name: a.displayName || a.name, status: a.status, has, hasVersion: h?.state === "installed" ? (h.version ?? null) : null, can };
    }),
    install: latest?.install ? installView(latest, names, installVersion) : null,
  };
}

/**
 * Removes the skill from several agents, one after the other, and says how each went. No code:
 * removing takes something away. Each agent removes only the folder the directory installed.
 */
export async function removeSkillFromAgents(actor: Actor, input: { skillId: string; vmIds: string[]; evenIfChanged?: boolean }): Promise<Array<{ vmId: string; result: "removed" | "changed" | "failed"; message: string | null }>> {
  mustManage(actor);
  const [skill] = await db.select({ name: orgSkill.name, kind: orgSkill.kind }).from(orgSkill).where(and(eq(orgSkill.id, input.skillId), eq(orgSkill.organizationId, actor.organizationId))).limit(1);
  if (!skill) throw new ORPCError("NOT_FOUND");
  const out: Array<{ vmId: string; result: "removed" | "changed" | "failed"; message: string | null }> = [];
  for (const vmId of [...new Set(input.vmIds)].slice(0, 100)) {
    try {
      // A set of notes is taken off as it is: the agent keeps no changed copy of its own to ask about.
      const r = skill.kind === "notes" ? await removeNotesFromAgent(actor, { vmId, name: skill.name }) : await removeSkillFromAgent(actor, { vmId, name: skill.name, evenIfChanged: input.evenIfChanged });
      out.push(r.removed ? { vmId, result: "removed", message: null } : { vmId, result: "changed", message: "The agent changed its copy of this skill, so it wasn’t removed." });
    } catch (error) {
      out.push({ vmId, result: "failed", message: error instanceof ORPCError ? error.message : skill.kind === "notes" ? "The notes weren’t removed." : "The skill wasn’t removed." });
    }
  }
  return out;
}
