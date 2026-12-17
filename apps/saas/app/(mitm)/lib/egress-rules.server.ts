import "server-only";
import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { brain } from "@/lib/db/schema/brain";
import { egressRule } from "@/lib/db/schema/mitm";
import type { EgressBoxOption, EgressEffect, EgressExit, EgressRuleListItem } from "./egress.schema";
import { loadManagedEgressRules, managedRuleListItem } from "./managed-egress.server";

/** What `brain.name` holds until someone renames it; the pages say "Your brain" instead. */
const DEFAULT_BRAIN_NAME = "Organization brain";

/**
 * Every box a rule can be scoped to: the agents by name first, then the brain. The brain is one box
 * among them, but not an agent; it is here so its own rules can say whose they are, and so a person
 * can scope a rule to it or filter by it. Internet access and Security rules both list them.
 */
export async function loadRuleBoxes(organizationId: string): Promise<EgressBoxOption[]> {
  const boxes = await db
    .select({ id: vm.id, name: vm.name, role: vm.role, metadata: vmConfig.metadata, brainName: brain.name })
    .from(vm)
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .leftJoin(brain, eq(brain.vmId, vm.id))
    .where(and(eq(vm.organizationId, organizationId), inArray(vm.role, ["openclaw", "gbrain"])))
    .orderBy(asc(vm.name));
  return boxes
    .map((b): EgressBoxOption =>
      b.role === "gbrain"
        ? { id: b.id, kind: "brain", name: b.brainName && b.brainName !== DEFAULT_BRAIN_NAME ? b.brainName : "Your brain" }
        : { id: b.id, kind: "agent", name: b.metadata?.displayName?.trim() || b.name },
    )
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "agent" ? -1 : 1));
}

/** A rule's row as the pages, the RPCs and the MCP list it. */
export function egressRuleListItem(r: typeof egressRule.$inferSelect): EgressRuleListItem {
  return {
    id: r.id,
    name: r.name,
    matchDomain: r.matchDomain,
    matchPath: r.matchPath,
    matchMethod: r.matchMethod,
    matchPort: r.matchPort,
    effect: r.effect as EgressEffect,
    exit: r.exit as EgressExit,
    exitCountry: r.exitCountry,
    priority: r.priority,
    enabled: r.enabled,
    vmId: r.vmId,
    aiReview: r.aiReview,
    aiPolicy: r.aiPolicy,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

/**
 * The organization's site rules in the firewall's order: lowest order first, oldest first inside one.
 * The ones ControlClaw adds for providers and channels (`managed`) are among them.
 */
export async function loadEgressRules(organizationId: string): Promise<EgressRuleListItem[]> {
  const [rules, managed] = await Promise.all([
    db.select().from(egressRule).where(eq(egressRule.organizationId, organizationId)).orderBy(asc(egressRule.priority), asc(egressRule.createdAt)),
    loadManagedEgressRules(organizationId),
  ]);
  const own = rules.map(egressRuleListItem);

  return [...managed.map(managedRuleListItem), ...own].sort((a, b) => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt));
}
