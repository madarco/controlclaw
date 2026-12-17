import "server-only";
import { and, desc, eq, gte, ne, notInArray, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { agentActivity } from "@/lib/db/schema/activity";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { pendingWhere } from "@/app/(requests)/lib/requests.rpc";
import { callVmAgentStatus, VmAgentHttpError } from "@/app/(vm)/lib/vm-command";
import { WRAPPER_TOOL_NAMES } from "@/app/(activity)/lib/sessions";
import { DAY_MS } from "@/app/(activity)/lib/stats";
import type { MemberRole } from "@/lib/permissions";
import {
  doingNowFor,
  doingNowFromBox,
  LAST_ACTIONS,
  LAST_ACTIONS_APPROVALS,
  mergeLastActions,
  requestVerdict,
  toolVerdict,
  type DoingNowView,
  type LastActionItem,
} from "./agent-now";

/**
 * Doing now and Last actions on an agent's Home tab (docs/plans/agent-stats.md, step 5). Doing now
 * is a live read of the agent (`GET /activity/now`), not stored: the request and who asked reach
 * the console only while somebody has the tab open. Last actions are the console's own rows.
 */

/** The read's budget: the tab asks every 5 s, and a slow agent must not pile reads up. */
export const DOING_NOW_TIMEOUT_MS = 4_000;
/** Requests that held the connection this long are long-polls (Telegram's `getUpdates`), not actions. */
const LONG_POLL_MS = 25_000;
/** How far back Last actions looks. Older than this, the list is empty. */
const LAST_ACTIONS_DAYS = 7;

async function loadAgent(organizationId: string, vmId: string) {
  const row = await db.query.vm.findFirst({ where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  return row;
}

/**
 * What the agent is working on now. Never throws for the agent's sake: what went wrong is the answer.
 * The request's text is for owners and admins only (`viewAgentRequestText`); a member gets the rest.
 */
export async function agentDoingNow(organizationId: string, vmId: string, role: MemberRole): Promise<DoingNowView> {
  const agent = await loadAgent(organizationId, vmId);
  if (agent.status !== "running") return { state: "off" };
  try {
    const raw = await callVmAgentStatus(agent, "/activity/now", "GET", DOING_NOW_TIMEOUT_MS);
    return doingNowFor(doingNowFromBox(raw, new Date()), role);
  } catch (err) {
    // 404: an agent from before Doing now (an unknown route). A 401 is a refused token, not an old agent.
    if (err instanceof VmAgentHttpError && err.status === 404) return { state: "old" };
    return { state: "unreachable" };
  }
}

/**
 * The agent's newest tool calls and requests, merged by time, with its open permission requests on
 * top. Three bounded reads on (organization_id, vm_id, source, occurred_at). The generic wrapper's
 * rows (`tool_call`, `dispatch_action`) are left out (every tool call also ships as itself), and so
 * are long-polls.
 */
export async function agentLastActions(organizationId: string, vmId: string, now = new Date()): Promise<LastActionItem[]> {
  await loadAgent(organizationId, vmId);
  const since = new Date(now.getTime() - LAST_ACTIONS_DAYS * DAY_MS);
  const scope = (source: string) => and(eq(agentActivity.organizationId, organizationId), eq(agentActivity.vmId, vmId), eq(agentActivity.source, source), gte(agentActivity.occurredAt, since));
  const [tools, requests, approvals] = await Promise.all([
    db
      .select({ at: agentActivity.occurredAt, status: agentActivity.status, name: sql<string | null>`${agentActivity.detail}->>'toolName'` })
      .from(agentActivity)
      .where(and(scope("tool_action"), notInArray(sql`coalesce(${agentActivity.detail}->>'toolName', '')`, [...WRAPPER_TOOL_NAMES]), ne(sql`coalesce(${agentActivity.detail}->>'toolName', '')`, "")))
      .orderBy(desc(agentActivity.occurredAt))
      .limit(LAST_ACTIONS),
    db
      .select({
        at: agentActivity.occurredAt,
        status: agentActivity.status,
        method: sql<string | null>`${agentActivity.detail}->>'method'`,
        host: sql<string | null>`${agentActivity.detail}->>'host'`,
      })
      .from(agentActivity)
      .where(and(scope("egress"), sql`coalesce((${agentActivity.detail}->>'durationMs')::numeric, 0) <= ${LONG_POLL_MS}`))
      .orderBy(desc(agentActivity.occurredAt))
      .limit(LAST_ACTIONS),
    db
      .select({ id: permissionRequest.id, title: permissionRequest.title, at: permissionRequest.createdAt })
      .from(permissionRequest)
      .where(and(pendingWhere(organizationId, now), eq(permissionRequest.vmId, vmId)))
      .orderBy(desc(permissionRequest.createdAt))
      .limit(LAST_ACTIONS_APPROVALS),
  ]);
  return mergeLastActions(
    approvals.map((a) => ({ kind: "approval", at: a.at.toISOString(), what: a.title.slice(0, 200), host: null, verdict: "ask", requestId: a.id })),
    [
      ...tools.map((t): LastActionItem => ({ kind: "tool", at: t.at.toISOString(), what: t.name ?? "tool", host: null, verdict: toolVerdict(t.status) })),
      ...requests.map((r): LastActionItem => ({ kind: "request", at: r.at.toISOString(), what: r.method || "request", host: r.host || null, verdict: requestVerdict(r.status) })),
    ],
  );
}
