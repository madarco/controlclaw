import "server-only";
import { createHash } from "node:crypto";
import { and, count, eq, inArray, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import type { z } from "zod";
import { db } from "@/lib/db";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { directoryRows, getOrgSkill, listBuiltinSkills, listOrgSkills } from "@/app/(skills)/lib/org-skills.server";
import { getOrgNotes, listOrgNotes } from "@/app/(notes)/lib/org-notes.server";
import { removeSkillFromAgents, skillAgentsView, startSkillInstall } from "@/app/(skills)/lib/skill-apply.server";
import { agentWritten } from "@/app/(mcp)/lib/agent-asks";
import {
  isSkillAsk,
  skillAskTitle,
  type SkillAskDetails,
  type SkillAskItem,
  type SkillAskProposal,
  type SkillAskTarget,
  type requestSkillInstallSchema,
  type requestSkillRemoveSchema,
} from "@/app/(mcp)/lib/skill-asks";
import { AgentRequestError, fileAgentRequest, settleAgentRequest, type AgentRef } from "./agent-requests.server";

/**
 * Skills and shared notes over the agent MCP (docs/features/mcp.md, "Skills and shared notes"):
 * what an agent may read about its organization's directory, and its two asks. An ask is a card on
 * Permission requests and nothing more until an owner or admin approves it. Approving runs the
 * function behind the console's own button, as the approver: `startSkillInstall`, after which the
 * firewall sends that person the confirmation code and they type it on the skill's page, or
 * `removeSkillFromAgents`.
 *
 * An agent never passes a code: there is no tool for it here, and the asks refuse the field.
 */

type Row = typeof permissionRequest.$inferSelect;
type Found = Awaited<ReturnType<typeof directoryRows>>[number];

/** A skill or a set of shared notes of this organization, by id, as the console has it now. Null when there is none. */
async function findItem(organizationId: string, id: string): Promise<{ ask: SkillAskItem; found: Found } | null> {
  for (const kind of ["skill", "notes"] as const) {
    const [found] = await directoryRows(organizationId, id, kind);
    if (found) return { ask: { id: found.row.id, kind, name: found.row.name, title: found.row.title, version: found.version, hash: found.hash }, found };
  }
  return null;
}

async function needItem(agent: AgentRef, id: string) {
  const item = await findItem(agent.organizationId, id);
  if (!item) throw new AgentRequestError("NOT_FOUND", "No skill or set of shared notes with that id in your organization. Use skills_list.");
  return item;
}

// ---- reads ----

/** The directory an agent can name: ControlClaw's skills, its organization's own, and the sets of shared notes. No file contents. */
export async function readSkills(agent: AgentRef) {
  const [skills, notes] = await Promise.all([listOrgSkills(agent.organizationId), listOrgNotes(agent.organizationId)]);
  return {
    // They come with every agent's software: listed so that an agent does not ask for one.
    controlclaw: listBuiltinSkills().map((s) => ({ name: s.name, title: s.title, description: s.description, onEveryAgent: s.everyAgent })),
    skills: skills.map((s) => ({ id: s.id, name: s.name, title: s.title, description: s.description, version: s.version, files: s.fileCount, canBeRun: s.runnable, forNewAgents: s.forNewAgents, agents: s.agents })),
    notes: notes.map((n) => ({ id: n.id, name: n.name, title: n.title, description: n.description, version: n.version, files: n.fileCount, bytes: n.bytes, forNewAgents: n.forNewAgents, agents: n.agents })),
  };
}

/** One skill or set: its version and its files by name and size. Never what is in a file, and never a setting's value. */
export async function readSkill(agent: AgentRef, id: string) {
  const { ask } = await needItem(agent, id);
  if (ask.kind === "notes") {
    const set = await getOrgNotes(agent.organizationId, id);
    return { id: set.id, kind: "notes" as const, name: set.name, title: set.title, description: set.description, version: set.version, bytes: set.bytes, forNewAgents: set.forNewAgents, files: set.summary.map((f) => ({ path: f.path, bytes: f.bytes })) };
  }
  const skill = await getOrgSkill(agent.organizationId, id);
  return {
    id: skill.id,
    kind: "skill" as const,
    name: skill.name,
    title: skill.title,
    description: skill.description,
    version: skill.version,
    bytes: skill.bytes,
    forNewAgents: skill.forNewAgents,
    files: skill.summary.map((f) => ({ path: f.path, bytes: f.bytes, canBeRun: f.is === "runnable" })),
    setsControlClawSettings: (skill.setup?.steps ?? []).map((s) => s.title),
    afterwardsAPersonDoes: (skill.setup?.todo ?? []).map((t) => t.title),
  };
}

const HAS = { this: "current", older: "older", none: "not_installed" } as const;

/** Which agents of the organization have which version of one skill or set, from the console's records. */
export async function readSkillAgents(agent: AgentRef, id: string) {
  const { ask } = await needItem(agent, id);
  // Read as a member reads the skill's page: nothing is brought up to date or asked of the firewall by this.
  const view = await skillAgentsView(agent.organizationId, "member", id);
  return {
    id: ask.id,
    kind: ask.kind,
    name: ask.name,
    currentVersion: view.version,
    agents: view.agents.map((a) => ({ agentId: a.vmId, name: a.name, you: a.vmId === agent.id, status: a.status, has: HAS[a.has], hasVersion: a.hasVersion })),
    // Whether one is under way, and nothing about its code.
    installUnderWay: view.install && ["preparing", "sending", "awaiting_code", "checking", "installing"].includes(view.install.phase) ? view.install.phase : null,
  };
}

// ---- asks ----

const fingerprintOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);

/** The agents an ask names, each one of this organization's; itself when none is named. */
async function targetsOf(agent: AgentRef, agentIds: string[] | undefined): Promise<SkillAskTarget[]> {
  const ids = [...new Set(agentIds?.length ? agentIds : [agent.id])];
  const rows = await db
    .select({ id: vm.id, name: vm.name, displayName: sql<string | null>`${vmConfig.metadata}->>'displayName'` })
    .from(vm)
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.organizationId, agent.organizationId), eq(vm.role, "openclaw"), inArray(vm.id, ids)));
  if (rows.length !== ids.length) throw new AgentRequestError("NOT_FOUND", "One of those agents is not in your organization. Use agents_list.");
  const byId = new Map(rows.map((r) => [r.id, r]));
  // In the order asked, so that the same ask again is the same request.
  return ids.sort().map((id) => ({ id, name: byId.get(id)!.displayName || byId.get(id)!.name, self: id === agent.id }));
}

const appliesTo = (agent: AgentRef, targets: SkillAskTarget[]) => (targets.length === 1 && targets[0]?.self ? `Only ${agent.name}` : targets.length === 1 ? targets[0]!.name : `${targets.length} agents`);

async function file(agent: AgentRef, family: SkillAskProposal["family"], input: { skill: string; agentIds?: string[]; reason: string }) {
  const { ask } = await needItem(agent, input.skill);
  const targets = await targetsOf(agent, input.agentIds);
  // One waiting ask for a skill or set at a time, whoever asks and whichever way: a second card for
  // it would only be noise, and an install and a remove of the same thing must not both wait. The
  // very same ask from the same agent is not counted: it gets its waiting request back, below.
  const key = [family, ask.id, ask.hash, targets.map((t) => t.id)];
  const fingerprint = fingerprintOf(key);
  const [waiting] = await db
    .select({ n: count() })
    .from(permissionRequest)
    .where(
      and(
        eq(permissionRequest.organizationId, agent.organizationId),
        eq(permissionRequest.kind, "settings_change"),
        eq(permissionRequest.status, "pending"),
        sql`${permissionRequest.proposal}->>'family' in ('skill_install', 'skill_remove')`,
        sql`${permissionRequest.proposal}->'item'->>'id' = ${ask.id}`,
        sql`${permissionRequest.externalId} not like ${`mcp:${agent.id}:${fingerprint}:%`}`,
      ),
    );
  if ((waiting?.n ?? 0) > 0) throw new AgentRequestError("CONFLICT", `A request about ${ask.kind === "notes" ? "those notes" : "that skill"} is already waiting for the owner.`);
  const proposal: SkillAskProposal = { family, item: ask, targets, agentName: agent.name };
  return fileAgentRequest(agent, { proposal: proposal as unknown as Record<string, unknown>, title: skillAskTitle(proposal), fingerprint, appliesTo: appliesTo(agent, targets), reason: agentWritten(input.reason) });
}

export const askSkillInstall = (agent: AgentRef, input: z.output<typeof requestSkillInstallSchema>) => file(agent, "skill_install", input);
export const askSkillRemove = (agent: AgentRef, input: z.output<typeof requestSkillRemoveSchema>) => file(agent, "skill_remove", input);

// ---- the card ----

const CAN = { ok: null, "has-it": "It has this version already.", "not-running": "It is not running, so it cannot install now.", "old-software": "Its software is too old to install this with a confirmation code. Update the agent first." } as const;

/** What the card shows about an ask, read from the console's own data at this moment. */
export async function skillAskDetails(organizationId: string, memberRole: MemberRole, requestId: string): Promise<SkillAskDetails> {
  if (!hasPermission(memberRole, "viewRequests")) throw new ORPCError("FORBIDDEN");
  const [row] = await db.select().from(permissionRequest).where(and(eq(permissionRequest.id, requestId), eq(permissionRequest.organizationId, organizationId), eq(permissionRequest.kind, "settings_change"))).limit(1);
  const proposal = row?.proposal as unknown;
  if (!row || !isSkillAsk(proposal)) throw new ORPCError("NOT_FOUND");
  const item = await findItem(organizationId, proposal.item.id);
  const gone = (t: SkillAskTarget) => ({ id: t.id, name: t.name, self: t.self, exists: false, has: "none" as const, hasVersion: null, problem: "That agent no longer exists." });
  if (!item) return { family: proposal.family, item: null, targets: proposal.targets.map(gone), codeHow: null };
  const [view, settings] = await Promise.all([
    skillAgentsView(organizationId, memberRole, item.ask.id),
    item.ask.kind === "skill" ? getOrgSkill(organizationId, item.ask.id).then((s) => (s.setup?.steps ?? []).map((step) => step.title)) : Promise.resolve([]),
  ]);
  const byId = new Map(view.agents.map((a) => [a.vmId, a]));
  return {
    family: proposal.family,
    item: {
      id: item.ask.id,
      kind: item.ask.kind,
      name: item.ask.name,
      title: item.ask.title,
      description: item.found.row.description,
      version: item.ask.version,
      changed: item.ask.hash !== proposal.item.hash,
      files: item.found.row.fileCount,
      runnable: item.found.row.runnableCount,
      settings,
    },
    targets: proposal.targets.map((t) => {
      const now = byId.get(t.id);
      if (!now) return gone(t);
      const problem = proposal.family === "skill_install" ? CAN[now.can] : now.has === "none" ? "It does not have it, so there is nothing to remove." : null;
      return { id: t.id, name: now.name, self: t.self, exists: true, has: now.has, hasVersion: now.hasVersion, problem };
    }),
    codeHow: proposal.family === "skill_install" ? view.codeHow : null,
  };
}

// ---- approval ----

const CHANGED = "It was changed or deleted since the agent asked, so this was not carried out. The agent can ask again.";
const refusal = (error: unknown, fallback: string) => (error instanceof ORPCError && error.message && error.message.length < 300 ? error.message : fallback);

/**
 * Carries out an approved ask, as the approver: their role is what counts, and their name is on
 * what is started. Refuses when the skill or set is no longer the one the agent asked about.
 *
 * An install is only started here. The agents get ready, the firewall sends the approver the
 * confirmation code, and they type it on the skill's or set's own page: no code passes through a
 * request, and none is ever taken from an agent.
 */
export async function applySkillAsk(
  row: Row,
  approver: { userId: string; memberRole: MemberRole },
  /** Tests only: what stands in for reaching real agents. */
  deps: { install?: typeof startSkillInstall; remove?: typeof removeSkillFromAgents } = {},
): Promise<Row> {
  const proposal = row.proposal as unknown;
  const actor = { userId: approver.userId, organizationId: row.organizationId, memberRole: approver.memberRole };
  const fail = (why: string) => settleAgentRequest(row, approver.userId, "failed", why);
  if (!isSkillAsk(proposal)) return fail("This request cannot be applied.");
  const done = (result: NonNullable<SkillAskProposal["result"]>) => settleAgentRequest(row, approver.userId, "applied", null, { ...proposal, result } as unknown as Record<string, unknown>);

  // The request has left "pending" by now: a read that fails must still settle it, or it is stuck.
  let item: Awaited<ReturnType<typeof findItem>>;
  try {
    item = await findItem(row.organizationId, proposal.item.id);
  } catch (error) {
    console.error("[mcp] the skill of an approved ask could not be read", { requestId: row.id, error });
    return fail("It could not be read just now, so this was not carried out. The agent can ask again.");
  }
  if (!item || item.ask.hash !== proposal.item.hash) return fail(CHANGED);
  // The same check the console's own procedures make before these functions.
  if (!mayApply(approver.memberRole)) return fail("Only an owner or admin can install or remove a skill or shared notes.");
  const vmIds = proposal.targets.map((t) => t.id);
  const words = item.ask.kind === "notes" ? "notes" : "skill";
  try {
    if (proposal.family === "skill_install") {
      // Only the agents that can take it now, as the card said: one that has this version already,
      // is not running or runs software too old for it is left out, and the rest is installed.
      const view = await skillAgentsView(row.organizationId, approver.memberRole, item.ask.id);
      const can = new Map(view.agents.map((a) => [a.vmId, a.can]));
      const todo = vmIds.filter((id) => can.get(id) === "ok");
      if (!todo.length) {
        const why = vmIds.map((id) => can.get(id));
        return fail(why.every((w) => w === "has-it") ? `${vmIds.length === 1 ? "That agent has" : "Those agents have"} this version already.` : `${vmIds.length === 1 ? "That agent cannot" : "None of those agents can"} install it now: an agent has to be running, with software that takes a confirmation code for it.`);
      }
      // The version the card showed, and no other: a save between the check above and here is refused.
      const { applyId } = await (deps.install ?? startSkillInstall)(actor, { skillId: item.ask.id, vmIds: todo, expectHash: proposal.item.hash });
      return done({ applyId });
    }
    // Only the agents the console's own record says have it, as the card said: an agent with no
    // record is not sent a remove by name, which for notes would take off a set the console never put there.
    const view = await skillAgentsView(row.organizationId, approver.memberRole, item.ask.id);
    const has = new Set(view.agents.filter((a) => a.has !== "none").map((a) => a.vmId));
    const from = vmIds.filter((id) => has.has(id));
    if (!from.length) return fail(`${vmIds.length === 1 ? "That agent does" : "Those agents do"} not have it, so there was nothing to remove.`);
    // A copy an agent changed is left in place, as the console's own Remove leaves it: the result says so.
    const removed = await (deps.remove ?? removeSkillFromAgents)(actor, { skillId: item.ask.id, vmIds: from });
    if (removed.length && removed.every((r) => r.result !== "removed")) return fail(removed[0]?.message ?? `The ${words} could not be removed.`);
    return done({ removed: removed.map((r) => ({ vmId: r.vmId, result: r.result })) });
  } catch (error) {
    // The person is told in the console's own words when it has some; the rest is for the log.
    if (!(error instanceof ORPCError)) console.error("[mcp] an approved skill ask could not be carried out", { requestId: row.id, error });
    return fail(refusal(error, proposal.family === "skill_install" ? `The install could not be started. Install it from the ${words === "notes" ? "set's" : "skill's"} page instead.` : `The ${words} could not be removed. Remove ${words === "notes" ? "them" : "it"} from the ${words === "notes" ? "set's" : "skill's"} page instead.`));
  }
}
