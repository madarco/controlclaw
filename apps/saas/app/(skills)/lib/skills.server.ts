import "server-only";
import { ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm, type VmConfigMetadata } from "@/lib/db/schema/vm";
import { templateOf } from "@/app/(templates)/lib/system-templates";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { getVmSkills, setVmSkillEnabled, VmAgentHttpError } from "@/app/(vm)/lib/vm-command";
import { emit } from "@/lib/events";
import { BUILTIN_SKILLS } from "./builtin-skills.generated";
import { directorySkillsOn, notesOn, updatesFor } from "./skill-installs.server";
import { skillCaptureView } from "./skill-capture.server";
import { groupSkills, notesRows, parseSkillsReport, type AgentSkillsView, type ExpectedNotes, type ExpectedSkills, type SetSkillEnabledInput } from "./skills.schema";

/**
 * An agent's Skills tab (docs/features/skills.md). The list is read from the agent when the tab is
 * open and is not stored: names, versions and hashes, checked by `parseSkillsReport`. The one change
 * is switching a skill on or off, which goes to the agent with the console's own key.
 */

type Actor = { userId: string; memberRole: string };
type VmRow = typeof vm.$inferSelect & { config?: { metadata: VmConfigMetadata | null } | null };

/** Switching a skill is a change to the agent, like starting or stopping it. */
const canManage = (role: string) => hasPermission(role as MemberRole, "manageAgents");

async function loadAgent(organizationId: string, vmId: string): Promise<VmRow> {
  const row = await db.query.vm.findFirst({ where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")), with: { config: { columns: { metadata: true } } } });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  return row;
}

/**
 * What should be in this agent's managed folder. Ours are known from `packages/skills`, built into
 * the console. The organization's are the skills the template this agent has carries, with the hash
 * of each as the console holds it (the copy kept with the agent, for one of the organization's own
 * templates). A skill installed by hand on the agent, with `cc-runbook`, is in neither and is
 * listed with the agent's own.
 */
function expectedSkills(metadata: VmConfigMetadata | null | undefined, directory: ExpectedSkills["directory"] = {}): ExpectedSkills {
  const organization: Record<string, string> = {};
  for (const step of templateOf(metadata, metadata?.template)?.steps ?? []) {
    // A name of ours is never the organization's, whatever a template calls its skill.
    if (step.skill?.hash && !Object.hasOwn(BUILTIN_SKILLS, step.skill.name)) organization[step.skill.name] = step.skill.hash;
  }
  return { controlclaw: BUILTIN_SKILLS, organization, directory };
}

/** The sets of notes the template this agent has carries, with the hash of each as the console holds it. */
function templateNotes(metadata: VmConfigMetadata | null | undefined): Record<string, string> {
  const sets: Record<string, string> = {};
  for (const step of templateOf(metadata, metadata?.template)?.steps ?? []) if (step.notes?.hash) sets[step.notes.set] = step.notes.hash;
  return sets;
}

function view(agent: VmRow, actor: Actor, status: AgentSkillsView["status"], raw?: unknown, directory?: ExpectedSkills["directory"], notes: Record<string, string> = {}, updates: ExpectedNotes["updates"] = {}): AgentSkillsView {
  const report = status === "ok" ? parseSkillsReport(raw) : null;
  return {
    vmId: agent.id,
    canManage: canManage(actor.memberRole),
    status: status === "ok" && !report ? "unreachable" : status,
    capture: skillCaptureView(agent.config?.metadata, { features: agent.software?.features, status: agent.status }, actor.memberRole as MemberRole),
    groups: groupSkills(report?.skills ?? [], expectedSkills(agent.config?.metadata, directory)),
    truncated: report?.truncated ?? false,
    notes: report?.notes ? notesRows(report.notes, { organization: notes, template: templateNotes(agent.config?.metadata), updates }, report.notesLocked) : null,
  };
}

/** Why the agent did not answer, as the tab says it. */
function failure(err: unknown): AgentSkillsView["status"] {
  // 401/404: an agent whose software is older than the skills report.
  return err instanceof VmAgentHttpError && (err.status === 401 || err.status === 404) ? "old" : "unreachable";
}

export async function runAgentSkills(organizationId: string, actor: Actor, vmId: string): Promise<AgentSkillsView> {
  const agent = await loadAgent(organizationId, vmId);
  if (agent.status !== "running") return view(agent, actor, "off");
  try {
    const [raw, directory, notes, skillUpdates, notesUpdates] = await Promise.all([getVmSkills(agent), directorySkillsOn(agent.id), notesOn(agent.id), updatesFor(agent.id, "skill"), updatesFor(agent.id, "notes")]);
    const withUpdates = Object.fromEntries(Object.entries(directory).map(([name, d]) => [name, { ...d, update: Object.hasOwn(skillUpdates, name) ? skillUpdates[name] : null }]));
    return view(agent, actor, "ok", raw, withUpdates, notes, notesUpdates);
  } catch (err) {
    return view(agent, actor, failure(err));
  }
}

/** Switches one skill. The page reads the list again by itself: the agent answers as soon as OpenClaw took the change. */
export async function runSetSkillEnabled(organizationId: string, actor: Actor, input: SetSkillEnabledInput): Promise<{ ok: true }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can switch a skill on or off." });
  const agent = await loadAgent(organizationId, input.vmId);
  if (agent.status !== "running") throw new ORPCError("CONFLICT", { message: "The agent isn’t running. Start it first." });
  try {
    await setVmSkillEnabled(agent, input.name, input.enabled);
  } catch (err) {
    if (err instanceof VmAgentHttpError && err.status === 404) throw new ORPCError("NOT_FOUND", { message: "This agent no longer has that skill. Refresh the list." });
    throw new ORPCError("BAD_GATEWAY", { message: "The agent didn’t apply the change. Try again in a moment.", cause: err });
  }
  // Who switched it is recorded here: the agent only sees the console's key, not the person.
  await emit({ type: "skill.switched", organizationId, actorUserId: actor.userId, payload: { vmId: agent.id, name: agent.name, skill: input.name, enabled: input.enabled } });
  return { ok: true };
}
