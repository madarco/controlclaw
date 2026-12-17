import "server-only";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { agentTemplateView, todoFactsFor } from "@/app/(templates)/lib/template-run.server";
import { listProblems } from "@/app/(problems)/lib/problems.server";
import type { ProblemView } from "@/app/(problems)/lib/problems.schema";
import { EMPTY_GLANCE, loadAgentGlances, type AgentGlance } from "./agent-glance.server";
import { MODEL_PROBLEM_KINDS, parseSetupSkips, setupSkipCookie, type SetupFacts, type SetupSkip } from "./setup-wizard";

/**
 * What the setup wizard needs about each running agent of an organization, newest first (the
 * Overview's order). One read of each table, whatever the number of agents. Agents that are not
 * running are left out: their card or page already says what is going on.
 *
 * `problems` and `glances`: what the page has read already. `todo: false` leaves the template's
 * to-do list out, for a page that has the agent's template view anyway (the agent page).
 */
export async function loadSetupFacts(
  organizationId: string,
  opts: { vmIds?: string[]; problems?: ProblemView[]; glances?: Map<string, AgentGlance>; todo?: boolean } = {},
): Promise<SetupFacts[]> {
  if (opts.vmIds && !opts.vmIds.length) return [];
  const rows = await db
    .select({ id: vm.id, name: vm.name, status: vm.status, software: vm.software, createdAt: vm.createdAt, metadata: vmConfig.metadata })
    .from(vm)
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), eq(vm.status, "running"), opts.vmIds ? inArray(vm.id, opts.vmIds) : undefined))
    .orderBy(desc(vm.createdAt));
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const one = ids.length === 1 ? ids[0] : undefined;
  const [glances, facts, problems] = await Promise.all([
    opts.glances ?? loadAgentGlances(organizationId, opts.vmIds ? ids : undefined),
    todoFactsFor(organizationId, ids),
    opts.problems ?? listProblems(organizationId, one ? { vmId: one } : {}).catch(() => [] as ProblemView[]),
  ]);
  return rows.map((row) => {
    const glance = glances.get(row.id) ?? EMPTY_GLANCE;
    const fact = facts.get(row.id) ?? {};
    const problem = problems.find((p) => p.vmId === row.id && MODEL_PROBLEM_KINDS.includes(p.kind));
    // The template's own list, as its card builds it. Without the settings steps' states, which
    // need the firewall: their "an owner has to confirm" items stay on the Template tab.
    const todo = opts.todo === false ? [] : agentTemplateView(row.metadata, { id: row.id, features: row.software?.features ?? null, status: row.status, createdAt: row.createdAt }, {}, fact).todo;
    return {
      vmId: row.id,
      name: row.metadata?.displayName || row.name,
      model: problem ? "failing" : glance.model ? "ok" : glance.modelApplying ? "applying" : "none",
      modelProblem: problem?.text ?? null,
      channel: fact["connect-channel"] === true,
      google: fact["connect-google"] === true,
      todo,
    };
  });
}

/** The steps skipped on each agent in this browser, from the request's cookies. */
export function setupSkipsFrom(cookies: { get(name: string): { value: string } | undefined }, vmIds: readonly string[], now = new Date()): Record<string, SetupSkip[]> {
  return Object.fromEntries(vmIds.map((id) => [id, parseSetupSkips(cookies.get(setupSkipCookie(id))?.value, now)]));
}
