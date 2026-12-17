import "server-only";
import { and, asc, eq, isNotNull, ne, notInArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { autoApproveCopy, securityRule } from "@/lib/db/schema/permissions";
import { connectorConnection } from "@/lib/db/schema/connectors";
import { serviceName } from "@/app/(integrations)/lib/connector-catalog";
import { findOrgMitmBox } from "./firewall-commands.server";

/**
 * Where the Auto approve rules are kept (docs/features/security-rules.md). A firewall that reports
 * `auto_approve` keeps and checks them itself: the console reads and changes them through it, and
 * `security_rule` is the copy older firewalls and older vm-agents are answered from (`evaluateRules`).
 */

type FirewallRow = Pick<typeof vm.$inferSelect, "id" | "organizationId" | "hetznerNetworkId" | "updateState" | "provider">;

/** The organization's copy row: when the firewall was sent the seed. */
export type AutoApproveCopyState = { seededAt: Date | null } | null | undefined;

/**
 * The firewall keeps the rules: its beat says so, or it was sent the seed and has not beaten since
 * without saying so. From the seed on, the console stops writing `security_rule` by itself at once,
 * not at the next beat. A firewall put back on an older version beats without the feature, and the
 * console goes back to its own copy.
 */
export function keepsAutoApprove(firewall: Pick<FirewallRow, "updateState"> | null | undefined, copy?: AutoApproveCopyState): boolean {
  if (!firewall) return false;
  if (firewall.updateState?.autoApprove === true) return true;
  const seededAt = copy?.seededAt;
  if (!seededAt) return false;
  const lastBeat = firewall.updateState?.at ? new Date(firewall.updateState.at) : null;
  return !lastBeat || lastBeat.getTime() <= seededAt.getTime();
}

export async function loadAutoApproveCopy(organizationId: string): Promise<{ version: number; seededAt: Date | null } | null> {
  const row = await db.query.autoApproveCopy.findFirst({ where: eq(autoApproveCopy.organizationId, organizationId), columns: { version: true, seededAt: true } });
  return row ?? null;
}

/** The organization's firewall when it keeps the Auto approve rules, else null. */
export async function autoApproveKeeper(organizationId: string) {
  const [box, copy] = await Promise.all([findOrgMitmBox(organizationId), loadAutoApproveCopy(organizationId)]);
  return box && keepsAutoApprove(box, copy) ? box : null;
}

/** True when the organization's firewall keeps the Auto approve rules. */
export async function firewallKeepsAutoApprove(organizationId: string): Promise<boolean> {
  return (await autoApproveKeeper(organizationId)) !== null;
}

/** The firewall was sent the seed: from now on the console changes the rules through it. */
export async function markAutoApproveSeeded(organizationId: string, now = new Date()): Promise<void> {
  await db
    .insert(autoApproveCopy)
    .values({ organizationId, seededAt: now })
    .onConflictDoUpdate({ target: autoApproveCopy.organizationId, set: { seededAt: sql`coalesce(${autoApproveCopy.seededAt}, ${now})` } });
}

/**
 * The agent, when it is behind this firewall: the same organization, an OpenClaw box that is secured
 * (an unsecured one does not go out through the firewall) and not being deleted, on the firewall's
 * network when both have one. A firewall raises and reads requests only for these; it never settles them.
 *
 * Two boxes with no network are not "on the same network": that read every row with no server id as
 * behind any firewall of its organization (byoc.md §10). An adopted agent is behind the firewall it
 * paired with, and nothing else.
 */
export async function agentBehindFirewall(
  firewall: Pick<FirewallRow, "id" | "organizationId" | "hetznerNetworkId"> & Partial<Pick<FirewallRow, "provider">>,
  agentVmId: string,
): Promise<{ id: string } | null> {
  const agent = await db.query.vm.findFirst({
    where: and(eq(vm.id, agentVmId), eq(vm.organizationId, firewall.organizationId), eq(vm.role, "openclaw"), eq(vm.secured, true), ne(vm.status, "deleting")),
    columns: { id: true, hetznerNetworkId: true, provider: true, adoption: true },
  });
  if (!agent) return null;
  if (agent.provider === "adopted" || firewall.provider === "adopted") {
    return agent.provider === "adopted" && agent.adoption?.pairingFirewallId === firewall.id ? { id: agent.id } : null;
  }
  if (firewall.hetznerNetworkId == null && agent.hetznerNetworkId == null) return null;
  if (firewall.hetznerNetworkId != null && agent.hetznerNetworkId != null && firewall.hetznerNetworkId !== agent.hetznerNetworkId) return null;
  return { id: agent.id };
}

/** A rule as the firewall keeps it (`cc_contracts::auto_approve::AutoRule`). */
export type FirewallAutoRule = {
  id: string;
  name: string;
  description: string;
  kinds: string[];
  title_like: string | null;
  title_match: "contains" | "exact";
  vm_id: string | null;
  effect: "allow" | "ask" | "block";
  enabled: boolean;
};

export function toFirewallRule(r: typeof securityRule.$inferSelect): FirewallAutoRule {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    kinds: r.kinds,
    title_like: r.titleLike,
    title_match: r.titleMatch === "exact" ? "exact" : "contains",
    vm_id: r.vmId,
    effect: r.effect as FirewallAutoRule["effect"],
    enabled: r.enabled,
  };
}

/**
 * The `egress-rules` reply's `auto_approve`: the names of the organization's connected apps, which an
 * app call's title uses, and, until the firewall keeps the rules, the console's own as its seed.
 * The firewall takes a seed once, so a rule changed here after that does not reach it.
 */
export async function autoApproveForFirewall(organizationId: string, opts: { seed: boolean }) {
  const [apps, seed] = await Promise.all([
    db
      .selectDistinct({ service: connectorConnection.service })
      .from(connectorConnection)
      .where(and(eq(connectorConnection.organizationId, organizationId), ne(connectorConnection.state, "removed"), isNotNull(connectorConnection.service))),
    opts.seed
      ? db
          .select()
          .from(securityRule)
          // Turned-off rules too: the firewall keeps them off, so they can be turned on there later.
          .where(and(eq(securityRule.organizationId, organizationId), eq(securityRule.locked, false)))
          // Every rule: the firewall takes them all, past the cap on new changes.
          .orderBy(asc(securityRule.priority), asc(securityRule.createdAt))
      : Promise.resolve(null),
  ]);
  return {
    app_names: Object.fromEntries(apps.map((a) => [a.service, serviceName(a.service)])),
    ...(seed ? { seed: seed.map(toFirewallRule) } : {}),
  };
}

/**
 * After the firewall keeps the rules, `security_rule` is the copy older vm-agents are answered from
 * (`evaluateRules`, for a raise that comes with no verdict) and the seed a firewall that lost its
 * store starts again from. Rewritten from a list the firewall answered with, in its order, but only
 * when that list's version is higher than the one copied last: the version check and the rewrite
 * are one transaction, so an older answer that arrives later never writes over a newer one. Locked
 * rows are the console's own and stay as they are. True when it copied.
 */
export async function mirrorAutoApproveRules(organizationId: string, rules: readonly FirewallAutoRule[], version: number): Promise<boolean> {
  if (!Number.isSafeInteger(version) || version <= 0) return false;
  const ids = rules.map((r) => r.id);
  return db.transaction(async (tx) => {
    const newer = await tx
      .insert(autoApproveCopy)
      .values({ organizationId, version })
      .onConflictDoUpdate({ target: autoApproveCopy.organizationId, set: { version }, setWhere: sql`${autoApproveCopy.version} < ${version}` })
      .returning({ version: autoApproveCopy.version });
    if (newer.length === 0) return false;
    await tx
      .delete(securityRule)
      .where(and(eq(securityRule.organizationId, organizationId), eq(securityRule.locked, false), ...(ids.length ? [notInArray(securityRule.id, ids)] : [])));
    for (const [i, r] of rules.entries()) {
      const row = {
        name: r.name,
        description: r.description,
        kinds: r.kinds,
        titleLike: r.title_like,
        titleMatch: r.title_match,
        vmId: r.vm_id,
        effect: r.effect,
        enabled: r.enabled,
        priority: i * 10,
        condDisplay: null,
      };
      await tx
        .insert(securityRule)
        .values({ id: r.id, organizationId, locked: false, ...row })
        .onConflictDoUpdate({ target: securityRule.id, set: row, setWhere: and(eq(securityRule.organizationId, organizationId), eq(securityRule.locked, false)) });
    }
    return true;
  });
}

/**
 * The console wrote `security_rule` itself (a firewall that does not keep the rules, or one rolled
 * back to before them): the copy no longer follows the firewall's list. Its version goes to 0, so the
 * next beat of a firewall that keeps the rules reads its list again and that list wins.
 */
export async function markAutoApproveCopyStale(organizationId: string): Promise<void> {
  await db.update(autoApproveCopy).set({ version: 0 }).where(eq(autoApproveCopy.organizationId, organizationId));
}
