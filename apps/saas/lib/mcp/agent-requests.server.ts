import "server-only";
import { createHash } from "node:crypto";
import { and, count, desc, eq, gt, inArray, like } from "drizzle-orm";
import type { z } from "zod";
import { db } from "@/lib/db";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { egressRule } from "@/lib/db/schema/mitm";
import { emit } from "@/lib/events";
import { runCreatePermissionRequest, runResolvePermissionRequest } from "@/app/(requests)/lib/permission-request.server";
import { permissionBus } from "@/app/(requests)/lib/permission-bus";
import { catalog } from "@/lib/tools/catalog";
import { callTool } from "@/lib/tools/catalog-tool";
import type { ToolClient } from "@/lib/tools/types";
import type { MemberRole } from "@/lib/permissions";
import {
  isWidening,
  titleFor,
  type EgressRuleShape,
  type EgressRuleSnapshot,
  type SettingsChangeProposal,
  type requestEgressCreateSchema,
  type requestEgressDeleteSchema,
  type requestEgressUpdateSchema,
} from "@/app/(mcp)/lib/settings-change";

/**
 * An agent's change requests (docs/plans/controlplane-mcp.md §6.2–§6.3, §7). The agent can only ask
 * for itself; every request is a `settings_change` card a person approves; approving it runs the
 * console's own procedure with the approver's session.
 */

export const REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_PENDING_PER_AGENT = 5;
export const MAX_PENDING_PER_ORG = 20;
export const MAX_NEW_PER_AGENT_PER_HOUR = 10;
/** After a deny, the same request is refused for this long. */
export const DENIED_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export type AgentRef = { id: string; name: string; organizationId: string };

export class AgentRequestError extends Error {
  constructor(
    public readonly code: "NOT_FOUND" | "TOO_MANY_REQUESTS" | "CONFLICT" | "BAD_REQUEST",
    message: string,
  ) {
    super(message);
  }
}

function shapeOf(row: typeof egressRule.$inferSelect): EgressRuleShape {
  return {
    matchDomain: row.matchDomain,
    matchMethod: row.matchMethod,
    matchPath: row.matchPath,
    matchPort: row.matchPort,
    effect: row.effect,
    enabled: row.enabled,
  };
}

function snapshotOf(row: typeof egressRule.$inferSelect): EgressRuleSnapshot {
  return { id: row.id, ...shapeOf(row), updatedAt: row.updatedAt.toISOString() };
}

/** Only a rule scoped to this agent itself: org-wide rules and a sibling's are read-only to it. */
async function ownRule(agent: AgentRef, ruleId: string) {
  const [row] = await db
    .select()
    .from(egressRule)
    .where(and(eq(egressRule.id, ruleId), eq(egressRule.organizationId, agent.organizationId), eq(egressRule.vmId, agent.id)))
    .limit(1);
  if (!row) throw new AgentRequestError("NOT_FOUND", "No rule with that id applies only to you. You can only ask to change your own rules.");
  return row;
}

type CreateInput = z.output<typeof requestEgressCreateSchema>;
type UpdateInput = z.output<typeof requestEgressUpdateSchema>;
type DeleteInput = z.output<typeof requestEgressDeleteSchema>;

export async function proposeEgress(
  agent: AgentRef,
  action: "create" | "update" | "delete",
  input: CreateInput | UpdateInput | DeleteInput,
): Promise<SettingsChangeProposal> {
  if (action === "create") {
    const i = input as CreateInput;
    const after: EgressRuleShape = {
      matchDomain: i.host,
      matchMethod: i.method ?? null,
      matchPath: i.path ?? null,
      // A port is only kept on tunnel rules, which an agent may not ask for.
      matchPort: null,
      effect: i.effect,
      enabled: true,
    };
    return {
      family: "egress_rule",
      action,
      tool: "egress_create_rule",
      input: {
        name: `${agent.name}: ${i.host}`.slice(0, 120),
        matchDomain: i.host,
        matchMethod: i.method ?? null,
        matchPath: i.path ?? null,
        effect: i.effect,
        vmId: agent.id,
      },
      before: null,
      after,
      base: null,
      widening: isWidening(null, after),
      agentName: agent.name,
    };
  }
  const row = await ownRule(agent, (input as UpdateInput | DeleteInput).ruleId);
  const before = shapeOf(row);
  if (action === "delete") {
    return {
      family: "egress_rule",
      action,
      tool: "egress_delete_rule",
      input: { id: row.id },
      before,
      after: null,
      base: snapshotOf(row),
      widening: isWidening(before, null),
      agentName: agent.name,
    };
  }
  const i = input as UpdateInput;
  const after: EgressRuleShape = {
    matchDomain: i.host ?? before.matchDomain,
    matchMethod: i.method === undefined ? before.matchMethod : i.method,
    matchPath: i.path === undefined ? before.matchPath : i.path,
    matchPort: before.matchPort,
    effect: i.effect ?? before.effect,
    enabled: i.enabled ?? before.enabled,
  };
  if (JSON.stringify(after) === JSON.stringify(before))
    throw new AgentRequestError("BAD_REQUEST", "That would change nothing.");
  return {
    family: "egress_rule",
    action,
    tool: "egress_update_rule",
    input: {
      id: row.id,
      matchDomain: after.matchDomain,
      matchMethod: after.matchMethod,
      matchPath: after.matchPath,
      effect: after.effect,
      enabled: after.enabled,
      // The rule stays this agent's; an update can never make it org-wide.
      vmId: agent.id,
    },
    before,
    after,
    base: snapshotOf(row),
    widening: isWidening(before, after),
    agentName: agent.name,
  };
}

function fingerprint(agent: AgentRef, proposal: SettingsChangeProposal): string {
  const canonical = JSON.stringify({ tool: proposal.tool, input: proposal.input, base: proposal.base?.updatedAt ?? null });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 24);
}

/** Files a rule change (see `fileAgentRequest`). */
export function fileSettingsChange(agent: AgentRef, proposal: SettingsChangeProposal, reason: string, now = new Date()) {
  return fileAgentRequest(agent, { proposal: proposal as unknown as Record<string, unknown>, title: titleFor(proposal), fingerprint: fingerprint(agent, proposal), appliesTo: `Only ${agent.name}`, reason }, now);
}

/**
 * Files the request, or explains why not: the same request already pending (returned again), the
 * same one denied in the last day, or a cap reached.
 */
export async function fileAgentRequest(
  agent: AgentRef,
  ask: { proposal: Record<string, unknown>; title: string; /** The same ask again has the same one. */ fingerprint: string; appliesTo: string; reason: string },
  now = new Date(),
): Promise<{ requestId: string; status: string; expiresAt: string | null; deduped: boolean }> {
  const prefix = `mcp:${agent.id}:${ask.fingerprint}:`;
  const [previous] = await db
    .select({ id: permissionRequest.id, status: permissionRequest.status, updatedAt: permissionRequest.updatedAt, expiresAt: permissionRequest.expiresAt })
    .from(permissionRequest)
    .where(and(eq(permissionRequest.organizationId, agent.organizationId), like(permissionRequest.externalId, `${prefix}%`)))
    .orderBy(desc(permissionRequest.createdAt))
    .limit(1);
  if (previous?.status === "pending")
    return { requestId: previous.id, status: "pending", expiresAt: previous.expiresAt?.toISOString() ?? null, deduped: true };
  if (previous?.status === "denied" && now.getTime() - previous.updatedAt.getTime() < DENIED_COOLDOWN_MS)
    throw new AgentRequestError("CONFLICT", `The owner denied this on ${previous.updatedAt.toISOString()}. Do not ask again today.`);

  const mine = and(eq(permissionRequest.organizationId, agent.organizationId), eq(permissionRequest.kind, "settings_change"));
  const [[agentPending], [orgPending], [lastHour]] = await Promise.all([
    db.select({ n: count() }).from(permissionRequest).where(and(mine, eq(permissionRequest.vmId, agent.id), eq(permissionRequest.status, "pending"))),
    db.select({ n: count() }).from(permissionRequest).where(and(mine, eq(permissionRequest.status, "pending"))),
    db.select({ n: count() }).from(permissionRequest).where(and(mine, eq(permissionRequest.vmId, agent.id), gt(permissionRequest.createdAt, new Date(now.getTime() - 3600_000)))),
  ]);
  if ((agentPending?.n ?? 0) >= MAX_PENDING_PER_AGENT)
    throw new AgentRequestError("TOO_MANY_REQUESTS", `You already have ${MAX_PENDING_PER_AGENT} requests waiting. Wait for the owner to answer them.`);
  if ((orgPending?.n ?? 0) >= MAX_PENDING_PER_ORG)
    throw new AgentRequestError("TOO_MANY_REQUESTS", "Your organization has too many requests waiting. Try again later.");
  if ((lastHour?.n ?? 0) >= MAX_NEW_PER_AGENT_PER_HOUR)
    throw new AgentRequestError("TOO_MANY_REQUESTS", `You asked ${MAX_NEW_PER_AGENT_PER_HOUR} times in the last hour. Try again later.`);

  const { row } = await runCreatePermissionRequest(agent.organizationId, {
    vmId: agent.id,
    kind: "settings_change",
    title: ask.title,
    detail: [
      ["The agent's reason (written by the agent)", ask.reason],
      ["Applies to", ask.appliesTo],
    ],
    externalId: `${prefix}${now.getTime()}`,
    expiresAt: new Date(now.getTime() + REQUEST_TTL_MS),
    source: "agent-mcp",
    proposal: ask.proposal,
  });
  return { requestId: row.id, status: row.status, expiresAt: row.expiresAt?.toISOString() ?? null, deduped: false };
}

export type AgentRequestView = {
  requestId: string;
  title: string;
  status: string;
  createdAt: string;
  expiresAt: string | null;
  failure: string | null;
  /** For an approved ask about agents or templates: what it started. */
  started?: { agentId?: string; batchId?: string; next?: string; removedFrom?: number; notRemovedFrom?: number };
};

/** What an approved ask started, from what approving it kept with the request. */
function startedBy(proposal: unknown): Pick<AgentRequestView, "started"> {
  const result = (proposal as { result?: { agentId?: unknown; batchId?: unknown; previewAsked?: unknown; applyId?: unknown; removed?: unknown } } | null)?.result;
  if (!result) return {};
  // A skill or shared notes: the install's id stays with the owner, whose code it waits for.
  if (typeof result.applyId === "string") return { started: { next: "Your owner approved it. The agents are getting ready. It is installed once your owner has confirmed it with the code their firewall sends them, or at once where no code can be sent; see skill_agents." } };
  if (Array.isArray(result.removed)) {
    const removed = result.removed.filter((r) => (r as { result?: unknown } | null)?.result === "removed").length;
    return { started: { removedFrom: removed, notRemovedFrom: result.removed.length - removed, next: "See skill_agents." } };
  }
  if (typeof result.agentId === "string") return { started: { agentId: result.agentId, next: "The agent is being created. See agents_list and template_state." } };
  if (typeof result.batchId === "string") return { started: { batchId: result.batchId, next: "The agents are being created one at a time. See batch_state." } };
  if (result.previewAsked === true) return { started: { next: "Your owner approved it and is looking at what the template would change. It is applied when they confirm; see template_state." } };
  return {};
}

function view(row: typeof permissionRequest.$inferSelect): AgentRequestView {
  return {
    requestId: row.id,
    title: row.title,
    status: row.status === "approved" ? "applying" : row.status,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    failure: row.status === "failed" ? (row.applyError ?? "It could not be applied.") : null,
    ...(row.status === "applied" ? startedBy(row.proposal) : {}),
  };
}

export async function listAgentRequests(agent: AgentRef): Promise<AgentRequestView[]> {
  const rows = await db
    .select()
    .from(permissionRequest)
    .where(and(eq(permissionRequest.organizationId, agent.organizationId), eq(permissionRequest.vmId, agent.id), eq(permissionRequest.kind, "settings_change")))
    .orderBy(desc(permissionRequest.createdAt))
    .limit(20);
  return rows.map(view);
}

export async function agentRequestStatus(agent: AgentRef, requestId: string): Promise<AgentRequestView> {
  const [row] = await db
    .select()
    .from(permissionRequest)
    .where(and(eq(permissionRequest.id, requestId), eq(permissionRequest.organizationId, agent.organizationId), eq(permissionRequest.vmId, agent.id), eq(permissionRequest.kind, "settings_change")))
    .limit(1);
  if (!row) throw new AgentRequestError("NOT_FOUND", "No request of yours has that id.");
  return view(row);
}

/** The agent withdraws its own pending request. Recorded as expired, by the system. */
export async function withdrawAgentRequest(agent: AgentRef, requestId: string): Promise<AgentRequestView> {
  await agentRequestStatus(agent, requestId);
  const [row] = await db
    .select({ id: permissionRequest.id })
    .from(permissionRequest)
    .where(and(eq(permissionRequest.id, requestId), eq(permissionRequest.status, "pending")))
    .limit(1);
  if (row) await runResolvePermissionRequest(agent.organizationId, { id: requestId }, "expired", { resolvedBy: "system" });
  return agentRequestStatus(agent, requestId);
}

/**
 * Applies an approved `settings_change` through the console procedure, as the approver: their role
 * check, their name on the decision log. Refuses a proposal whose rule changed since the agent
 * asked. Sets `applied` or `failed`.
 */
/**
 * The end of an approved request: `applied` or `failed`, with the reason, an Activity row and a
 * message to open tabs. `proposal` replaces the stored one (to keep what was started with it).
 */
export async function settleAgentRequest(
  row: typeof permissionRequest.$inferSelect,
  approverUserId: string,
  status: "applied" | "failed",
  applyError: string | null,
  proposal?: Record<string, unknown>,
): Promise<typeof permissionRequest.$inferSelect> {
  const [updated] = await db
    .update(permissionRequest)
    .set({ status, appliedAt: status === "applied" ? new Date() : null, applyError, ...(proposal ? { proposal } : {}) })
    .where(and(eq(permissionRequest.id, row.id), inArray(permissionRequest.status, ["approved"])))
    .returning();
  await emit({
    type: status === "applied" ? "settings_change.applied" : "settings_change.failed",
    organizationId: row.organizationId,
    actorUserId: approverUserId,
    payload: { id: row.id, title: row.title, vmId: row.vmId, ...(applyError ? { error: applyError } : {}) },
  });
  permissionBus.publish(row.organizationId, { type: "resolved", id: row.id, status });
  return updated ?? row;
}

export async function applySettingsChange(
  row: typeof permissionRequest.$inferSelect,
  approver: { userId: string; memberRole: MemberRole; client: ToolClient },
): Promise<typeof permissionRequest.$inferSelect> {
  const proposal = row.proposal as unknown as SettingsChangeProposal | null;
  const settle = (status: "applied" | "failed", applyError: string | null) => settleAgentRequest(row, approver.userId, status, applyError);
  if (!proposal || proposal.family !== "egress_rule") return settle("failed", "This request cannot be applied.");

  if (proposal.base) {
    const [current] = await db.select().from(egressRule).where(and(eq(egressRule.id, proposal.base.id), eq(egressRule.organizationId, row.organizationId))).limit(1);
    if (!current || current.updatedAt.toISOString() !== proposal.base.updatedAt)
      return settle("failed", "This rule changed since the agent asked.");
  }
  const tool = catalog.find((t) => t.name === proposal.tool);
  if (!tool) return settle("failed", "This request cannot be applied.");
  const parsed = tool.input.safeParse(proposal.input);
  if (!parsed.success) return settle("failed", "This request no longer matches what the console accepts.");
  try {
    await callTool(tool, approver.client, parsed.data, { memberRole: approver.memberRole, organizationId: row.organizationId });
  } catch {
    return settle("failed", "The console refused it. Make the change on the Internet access page instead.");
  }
  return settle("applied", null);
}
