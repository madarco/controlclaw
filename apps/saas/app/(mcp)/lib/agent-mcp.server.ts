import "server-only";
import { and, eq } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { db } from "@/lib/db";
import { organization } from "@/lib/db/schema/auth";
import { vm } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { effectiveAgentMcp, type AgentMcpForAgentView, type AgentMcpModeValue, type AgentMcpView } from "./agent-mcp.schema";

/** The organization's "ControlClaw tools for agents" setting (docs/plans/controlplane-mcp.md §9). */
export async function runGetAgentMcp(organizationId: string, role: MemberRole): Promise<AgentMcpView> {
  const [[org], boxes] = await Promise.all([
    db.select({ mode: organization.agentMcp }).from(organization).where(eq(organization.id, organizationId)).limit(1),
    db.select({ role: vm.role, access: vm.access, software: vm.software, status: vm.status, provider: vm.provider }).from(vm).where(and(eq(vm.organizationId, organizationId))),
  ]);
  const firewall = boxes.find((b) => b.role === "mitm");
  const agents = boxes.filter((b) => b.role === "openclaw" && b.status !== "deleting");
  return {
    mode: org?.mode ?? "off",
    canManage: hasPermission(role, "manageAgents"),
    firewallReady: firewall ? firewall.access?.controlplaneMcp === true : null,
    agents: agents.length,
    agentsReady: agents.filter((a) => a.software?.features?.includes("console_mcp")).length,
    byoc: firewall?.provider === "adopted",
  };
}

/**
 * Turning it on needs no code: it does not widen what an agent can reach on the internet or what
 * the firewall holds. It lets agents read settings the control plane already has and ask for
 * changes a person approves (the code-only-for-zero-trust rule).
 */
export async function runSetAgentMcp(
  mode: AgentMcpModeValue,
  actor: { userId: string; organizationId: string; memberRole: MemberRole },
): Promise<AgentMcpView> {
  if (!hasPermission(actor.memberRole, "manageAgents")) throw new ORPCError("FORBIDDEN");
  await db.update(organization).set({ agentMcp: mode }).where(eq(organization.id, actor.organizationId));
  // `directChanges`: setting "read and ask" from now on also lets agents make the narrowing changes
  // on themselves, as this person (docs/plans/mcp-parity.md). A setting saved before that counted
  // for requests only, so it is not taken as consent to direct changes.
  await emit({ type: "agent_mcp.mode", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { mode, ...(mode === "read_and_request" ? { directChanges: true } : {}) } });
  return runGetAgentMcp(actor.organizationId, actor.memberRole);
}

/** One agent's ControlClaw tools: the organization's setting, its own, and whether its box has the entry. */
export async function runGetAgentMcpForAgent(organizationId: string, vmId: string, role: MemberRole): Promise<AgentMcpForAgentView> {
  const [[org], [agent], [firewall]] = await Promise.all([
    db.select({ mode: organization.agentMcp }).from(organization).where(eq(organization.id, organizationId)).limit(1),
    db
      .select({ override: vm.agentMcp, software: vm.software, role: vm.role, provider: vm.provider })
      .from(vm)
      .where(and(eq(vm.id, vmId), eq(vm.organizationId, organizationId)))
      .limit(1),
    db.select({ access: vm.access }).from(vm).where(and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm"))).limit(1),
  ]);
  if (!agent || agent.role !== "openclaw") throw new ORPCError("NOT_FOUND");
  const orgMode = org?.mode ?? "off";
  const override = agent.override ?? null;
  return {
    orgMode,
    override,
    effective: effectiveAgentMcp(orgMode, override),
    canManage: hasPermission(role, "manageAgents"),
    configured: agent.software?.features?.includes("console_mcp") === true,
    firewallReady: firewall ? firewall.access?.controlplaneMcp === true : null,
    byoc: agent.provider === "adopted",
  };
}

export async function runSetAgentMcpForAgent(
  vmId: string,
  override: "off" | "read" | null,
  actor: { userId: string; organizationId: string; memberRole: MemberRole },
): Promise<AgentMcpForAgentView> {
  if (!hasPermission(actor.memberRole, "manageAgents")) throw new ORPCError("FORBIDDEN");
  const [updated] = await db
    .update(vm)
    .set({ agentMcp: override })
    .where(and(eq(vm.id, vmId), eq(vm.organizationId, actor.organizationId), eq(vm.role, "openclaw")))
    .returning({ id: vm.id });
  if (!updated) throw new ORPCError("NOT_FOUND");
  await emit({ type: "agent_mcp.agent", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { vmId, override } });
  return runGetAgentMcpForAgent(actor.organizationId, vmId, actor.memberRole);
}
