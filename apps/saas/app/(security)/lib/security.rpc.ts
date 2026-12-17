import { ORPCError } from "@orpc/server";
import { and, asc, eq, sql } from "drizzle-orm";
import { authedProcedure } from "@/lib/orpc";
import { db, cuid } from "@/lib/db";
import { securityRule } from "@/lib/db/schema/permissions";
import { hasPermission } from "@/lib/permissions";
import { deriveCondFromMatchers } from "./security-engine";
import { countAutoApproveHits } from "./security-counts.server";
import { firewallKeepsAutoApprove, markAutoApproveCopyStale } from "@/app/(mitm)/lib/auto-approve.server";
import { autoApproveChangeId, autoApproveChangeInput, autoApproveConfirm, autoRuleToItem, itemToAutoRule, newAutoRuleId, patchAutoRule, type AutoApproveChange } from "@controlclaw/console-ui/lib/auto-approve-schema";
import { NEXT_EFFECT } from "@controlclaw/console-ui/lib/security-schema";
import {
  autoApproveChangeStatus,
  confirmAutoApproveChange,
  proposeAndSettle,
  proposeAutoApproveChange,
  readAutoApproveRules,
  readAutoApproveRulesOf,
  waitingAutoApproveChange,
  type AutoApproveChangeStatus,
} from "./auto-approve-rules.server";
import {
  createSecurityRuleInputSchema,
  cycleSecurityRuleEffectInputSchema,
  deleteSecurityRuleInputSchema,
  updateSecurityRuleInputSchema,
  type RuleEffect,
  type SecurityRuleListItem,
  type SecurityRuleMutation,
  type TitleMatch,
} from "./security.schema";

type Row = typeof securityRule.$inferSelect;

function serialize(row: Row): SecurityRuleListItem {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    condDisplay: row.condDisplay,
    cond: row.condDisplay ?? deriveCondFromMatchers(row.kinds, row.titleLike, row.vmId, row.titleMatch),
    enabled: row.enabled,
    locked: row.locked,
    priority: row.priority,
    kinds: row.kinds,
    titleLike: row.titleLike,
    titleMatch: (row.titleMatch === "exact" ? "exact" : "contains") as TitleMatch,
    vmId: row.vmId,
    effect: row.effect as RuleEffect,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function requireManage(memberRole: string) {
  if (!hasPermission(memberRole as Parameters<typeof hasPermission>[0], "manageSecurityRules")) {
    throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  }
}

function mutableRuleWhere(id: string, organizationId: string) {
  return and(
    eq(securityRule.id, id),
    eq(securityRule.organizationId, organizationId),
    eq(securityRule.locked, false),
  );
}

async function throwMutationError(id: string, organizationId: string): Promise<never> {
  const [row] = await db
    .select({ locked: securityRule.locked })
    .from(securityRule)
    .where(and(eq(securityRule.id, id), eq(securityRule.organizationId, organizationId)))
    .limit(1);
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Security rule not found" });
  throw new ORPCError("FORBIDDEN", { message: "Core rules can’t be changed" });
}

/**
 * A firewall that keeps the Auto approve rules is the only place they are read and changed
 * (docs/features/security-rules.md); `security_rule` is then only what older firewalls are answered from.
 */
type Session = { organizationId: string; userId: string; memberRole: string };

async function onFirewall(session: Session): Promise<boolean> {
  return firewallKeepsAutoApprove(session.organizationId);
}

/** A change made on the firewall, said as the rule it is about. */
function mutation(item: SecurityRuleListItem, s: AutoApproveChangeStatus): SecurityRuleMutation {
  return {
    ...item,
    changeId: s.changeId,
    status: s.status === "awaiting_code" ? "awaiting_code" : "applied",
    sentVia: s.sentVia,
  };
}

async function firewallRules(session: Session) {
  const { rules } = await readAutoApproveRulesOf(session.organizationId, session.userId);
  return rules;
}

async function firewallRule(session: Session, id: string) {
  const rules = await firewallRules(session);
  const at = rules.findIndex((r) => r.id === id);
  if (at < 0) throw new ORPCError("NOT_FOUND", { message: "Security rule not found" });
  return { rule: rules[at]!, at };
}

async function settle(session: Session, change: AutoApproveChange) {
  return proposeAndSettle(session.organizationId, change, session.userId);
}

const listSecurityRules = authedProcedure.handler(async ({ context }): Promise<SecurityRuleListItem[]> => {
  if (await onFirewall(context.session)) {
    const rules = await firewallRules(context.session);
    return rules.map(autoRuleToItem);
  }
  const rows = await db
    .select()
    .from(securityRule)
    .where(eq(securityRule.organizationId, context.session.organizationId))
    .orderBy(asc(securityRule.priority), asc(securityRule.createdAt));
  return rows.map(serialize);
});

const createSecurityRule = authedProcedure
  .input(createSecurityRuleInputSchema)
  .handler(async ({ input, context }): Promise<SecurityRuleMutation> => {
    requireManage(context.session.memberRole);
    if (await onFirewall(context.session)) {
      // On the firewall `priority` is the position in its list (0 is first); the default, 100, puts
      // it last in any list shorter than that, where it shadows none of the rules already there.
      const rule = itemToAutoRule(newAutoRuleId(), input);
      const at = Math.min(input.priority, (await firewallRules(context.session)).length);
      return mutation(autoRuleToItem(rule, at), await settle(context.session, { op: "put", rule, at }));
    }
    // The console's own table: the copy of a firewall's list no longer follows it.
    await markAutoApproveCopyStale(context.session.organizationId);
    const id = cuid();
    const [row] = await db
      .insert(securityRule)
      .values({
        id,
        organizationId: context.session.organizationId,
        name: input.name,
        description: input.description,
        condDisplay: input.condDisplay ?? null,
        enabled: input.enabled,
        locked: false,
        priority: input.priority,
        kinds: input.kinds,
        titleLike: input.titleLike ?? null,
        titleMatch: input.titleMatch,
        vmId: input.vmId ?? null,
        effect: input.effect,
      })
      .returning();
    return serialize(row);
  });

const updateSecurityRule = authedProcedure
  .input(updateSecurityRuleInputSchema)
  .handler(async ({ input, context }): Promise<SecurityRuleMutation> => {
    requireManage(context.session.memberRole);
    const organizationId = context.session.organizationId;
    if (await onFirewall(context.session)) {
      const { rule, at } = await firewallRule(context.session, input.id);
      const next = patchAutoRule(rule, input);
      // `priority` is the position: a move is its own change, as in the editor.
      if (input.priority !== undefined && input.priority !== at) {
        if (JSON.stringify(next) !== JSON.stringify(patchAutoRule(rule, {})))
          throw new ORPCError("BAD_REQUEST", { message: "Change the position on its own, then save the rest." });
        return mutation(autoRuleToItem(rule, input.priority), await settle(context.session, { op: "move", id: rule.id, to: input.priority }));
      }
      return mutation(autoRuleToItem(next, at), await settle(context.session, { op: "put", rule: next }));
    }
    // The console's own table: the copy of a firewall's list no longer follows it.
    await markAutoApproveCopyStale(context.session.organizationId);

    const patch: Partial<typeof securityRule.$inferInsert> = {};
    if (input.name !== undefined) patch.name = input.name;
    if (input.description !== undefined) patch.description = input.description;
    if (input.condDisplay !== undefined) patch.condDisplay = input.condDisplay ?? null;
    if (input.enabled !== undefined) patch.enabled = input.enabled;
    if (input.priority !== undefined) patch.priority = input.priority;
    if (input.kinds !== undefined) patch.kinds = input.kinds;
    if (input.titleLike !== undefined) patch.titleLike = input.titleLike ?? null;
    if (input.titleMatch !== undefined) patch.titleMatch = input.titleMatch;
    if (input.vmId !== undefined) patch.vmId = input.vmId ?? null;
    if (input.effect !== undefined) patch.effect = input.effect;

    if (Object.keys(patch).length === 0) {
      const [row] = await db
        .select()
        .from(securityRule)
        .where(mutableRuleWhere(input.id, organizationId))
        .limit(1);
      if (!row) await throwMutationError(input.id, organizationId);
      return serialize(row);
    }

    const [row] = await db
      .update(securityRule)
      .set(patch)
      .where(mutableRuleWhere(input.id, organizationId))
      .returning();
    if (!row) await throwMutationError(input.id, organizationId);
    return serialize(row);
  });

const deleteSecurityRule = authedProcedure
  .input(deleteSecurityRuleInputSchema)
  .handler(async ({ input, context }): Promise<{ id: string; changeId?: string; status?: "applied" | "awaiting_code"; sentVia?: string | null }> => {
    requireManage(context.session.memberRole);
    const organizationId = context.session.organizationId;
    if (await onFirewall(context.session)) {
      await firewallRule(context.session, input.id);
      const s = await settle(context.session, { op: "delete", id: input.id });
      return { id: input.id, changeId: s.changeId, status: s.status === "awaiting_code" ? "awaiting_code" : "applied", sentVia: s.sentVia };
    }
    // The console's own table: the copy of a firewall's list no longer follows it.
    await markAutoApproveCopyStale(context.session.organizationId);
    const deleted = await db
      .delete(securityRule)
      .where(mutableRuleWhere(input.id, organizationId))
      .returning({ id: securityRule.id });
    if (deleted.length === 0) await throwMutationError(input.id, organizationId);
    return { id: input.id };
  });

const cycleSecurityRuleEffect = authedProcedure
  .input(cycleSecurityRuleEffectInputSchema)
  .handler(async ({ input, context }): Promise<SecurityRuleMutation> => {
    requireManage(context.session.memberRole);
    const organizationId = context.session.organizationId;
    if (await onFirewall(context.session)) {
      const { rule, at } = await firewallRule(context.session, input.id);
      const next = { ...rule, effect: NEXT_EFFECT[rule.effect] };
      return mutation(autoRuleToItem(next, at), await settle(context.session, { op: "put", rule: next }));
    }
    // The console's own table: the copy of a firewall's list no longer follows it.
    await markAutoApproveCopyStale(context.session.organizationId);
    const [row] = await db
      .update(securityRule)
      .set({
        effect: sql`CASE ${securityRule.effect}
          WHEN 'allow' THEN 'ask'
          WHEN 'ask' THEN 'block'
          ELSE 'allow'
        END`,
      })
      .where(mutableRuleWhere(input.id, organizationId))
      .returning();
    if (!row) await throwMutationError(input.id, organizationId);
    return serialize(row);
  });

/** Each Auto approve rule's requests in the last 7 days, by rule name. */
const counts = authedProcedure.handler(async ({ context }): Promise<Record<string, number>> => {
  requireManage(context.session.memberRole);
  return countAutoApproveHits(context.session.organizationId);
});

/** The rules on a firewall that keeps them, for the shared tab's code flow (`useRulesChange`). */
export const autoApproveRouter = {
  get: authedProcedure.handler(({ context: { session } }) => readAutoApproveRules(session)),
  change: authedProcedure.input(autoApproveChangeInput).handler(({ context: { session }, input }) => proposeAutoApproveChange(session, input.change)),
  status: authedProcedure.input(autoApproveChangeId).handler(({ context: { session }, input }) => autoApproveChangeStatus(session, input.changeId)),
  confirm: authedProcedure.input(autoApproveConfirm).handler(({ context: { session }, input }) => confirmAutoApproveChange(session, input.changeId, input.code)),
  cancel: authedProcedure.input(autoApproveChangeId).handler(({ context: { session }, input }) => confirmAutoApproveChange(session, input.changeId)),
  waiting: authedProcedure.handler(({ context: { session } }) => waitingAutoApproveChange(session)),
};

export const securityRouter = {
  listSecurityRules,
  counts,
  createSecurityRule,
  updateSecurityRule,
  deleteSecurityRule,
  cycleSecurityRuleEffect,
};
