import "server-only";
import { agentStatusPatch } from "./adopted";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { findOrgMitmBox, queueFirewallCommand, type FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";

/**
 * Console calls to an adopted agent (docs/plans/byoc.md §5). Such an agent has no public hostname,
 * so the console asks its firewall to make the call (`agent.call {vmId, route}`): the firewall calls
 * the vm-agent at its `agent_addr` with a console token signed with its own key, which unmanaged
 * mode takes on exactly these routes. The answer rides a later beat.
 */

import { type AgentCallRoute } from "./agent-call-route";
export { AGENT_CALL_ROUTES, agentCallRouteOf, type AgentCallRoute } from "./agent-call-route";

export class AgentCallError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

type AgentRow = Pick<typeof vm.$inferSelect, "id" | "organizationId">;

/** Queue the call. Returns the command's id; the caller may wait for it or not. */
export async function queueAgentCall(agent: AgentRow, route: AgentCallRoute, requestedByUserId: string | null = null): Promise<string> {
  const firewall = await findOrgMitmBox(agent.organizationId);
  if (!firewall) throw new AgentCallError("This agent's firewall is gone.", 503);
  // A read already on its way answers this one too: pages poll status for every agent, and each
  // call is a command the firewall takes one beat at a time. Actions are queued every time.
  if (route === "status" || route === "health") {
    const open = await db.query.firewallCommand.findFirst({
      where: and(
        eq(firewallCommand.mitmVmId, firewall.id),
        eq(firewallCommand.action, "agent.call"),
        inArray(firewallCommand.status, ["queued", "sent"]),
        sql`${firewallCommand.payload}->>'vmId' = ${agent.id}`,
        sql`${firewallCommand.payload}->>'route' = ${route}`,
        gt(firewallCommand.createdAt, new Date(Date.now() - 60_000)),
      ),
      columns: { id: true },
    });
    if (open) return open.id;
  }
  const { id } = await queueFirewallCommand({
    organizationId: agent.organizationId,
    mitmVmId: firewall.id,
    action: "agent.call",
    payload: { vmId: agent.id, route },
    requestedByUserId,
  });
  return id;
}

const POLL_MS = 400;

/**
 * The call, waited for under `timeoutMs`: the agent's answer, or an error saying where it stopped
 * (the firewall never took it, or the agent did not answer it).
 */
export async function adoptedAgentCall(agent: AgentRow, route: AgentCallRoute, timeoutMs: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const id = await queueAgentCall(agent, route);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, id), columns: { status: true, result: true } });
    if (row?.status === "done") return (row.result?.data as Record<string, unknown> | undefined) ?? {};
    if (row?.status === "failed") throw new AgentCallError(row.result?.message || "The agent did not answer its firewall.", 502);
    if (row?.status === "expired") throw new AgentCallError("Your firewall did not take this call.", 504);
    if (Date.now() >= deadline || signal?.aborted) {
      throw new AgentCallError(row?.status === "sent" ? "Your firewall took this call and has not answered yet." : "Your firewall has not taken this call yet.", 504);
    }
    await new Promise((r) => setTimeout(r, Math.min(POLL_MS, Math.max(0, deadline - Date.now()))));
  }
}

/** An `agent.call` result on a beat: a `status` answer is kept, for pages that should not wait. */
export async function onAgentCallResult(_box: { id: string; organizationId: string }, row: FirewallCommandRow): Promise<void> {
  const vmId = typeof row.payload?.vmId === "string" ? row.payload.vmId : null;
  if (!vmId) return;
  const agent = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, row.organizationId), eq(vm.provider, "adopted")),
    columns: { adoption: true },
  });
  if (!agent) return;
  const route = row.payload?.route;
  const data = (row.result?.data ?? {}) as Record<string, unknown>;
  // An update a console before the firewall's code queued (`agent.call update`): its change is
  // settled by this answer, a refusal from a firewall that now asks for the code included.
  if (route === "update" && typeof row.payload?.changeId === "string") {
    const { settleAdoptedUpdate } = await import("@/app/(agents)/lib/agent-update.server");
    await settleAdoptedUpdate(row.organizationId, row.payload.changeId, row.status === "done", row.result?.message ?? null);
    return;
  }
  const state = row.status === "done" ? (typeof data.state === "string" ? data.state : route === "stop" ? "stopped" : "running") : null;
  if (route !== "status" && route !== "start" && route !== "stop" && route !== "restart") return;
  const { patchAdoption } = await import("./adopt.server");
  const now = new Date();
  // What the machine runs, and its last answer to an update: only `/status` says (byoc.md, Update).
  const software = route === "status" && row.status === "done" ? agentStatusPatch(agent.adoption, data, now) : null;
  await patchAdoption(vmId, { lastStatus: { at: now.toISOString(), state }, ...software });
}
