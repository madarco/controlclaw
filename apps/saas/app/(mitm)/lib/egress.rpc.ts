import { ORPCError } from "@orpc/server";
import { and, asc, eq } from "drizzle-orm";
import { authedProcedure } from "@/lib/orpc";
import { db, cuid } from "@/lib/db";
import { egressRule } from "@/lib/db/schema/mitm";
import { vm } from "@/lib/db/schema/vm";
import { hasPermission } from "@/lib/permissions";
import { emit } from "@/lib/events";
import {
  createEgressRuleInputSchema,
  cycleEgressRuleEffectInputSchema,
  deleteEgressRuleInputSchema,
  updateEgressRuleInputSchema,
  NEXT_EGRESS_EFFECT,
  aiReviewAllowed,
  residentialAllowed,
  type EgressEffect,
  type EgressExit,
  type EgressRuleListItem,
} from "./egress.schema";
import { assertNoSwapOverlap, ensureIncludedExitCarriesCountry } from "./exit.server";
import { normalizeCountry } from "./countries";
import { BRAIN_RULE_LOCKED_MESSAGE, isBrainManagedRule } from "./brain-rules";
import { MANAGED_EGRESS_ID_PREFIX } from "@controlclaw/console-ui/lib/managed-egress";
import { egressRuleListItem, loadEgressRules } from "./egress-rules.server";
import {
  addAiFalseAlarmInputSchema,
  AI_FALSE_ALARMS_MAX,
  openAiReviewHistoryInputSchema,
  removeAiFalseAlarmInputSchema,
  updateEgressAiInstructionsInputSchema,
  updateEgressAiSettingsInputSchema,
  type AiFalseAlarmItem,
  type EgressAiView,
} from "./egress-ai.schema";
import { loadEgressAiView, openAiReviewHistory, requestAiScan, saveEgressAiInstructions, saveEgressAiSettings } from "./egress-ai.server";
import { addAiFalseAlarm, listAiFalseAlarms, removeAiFalseAlarm } from "./ai-false-alarms.server";

type Row = typeof egressRule.$inferSelect;
const serialize = egressRuleListItem;

function requireManage(memberRole: string) {
  if (!hasPermission(memberRole as Parameters<typeof hasPermission>[0], "manageEgressRules")) {
    throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  }
}

/**
 * Settle a rule's exit against its effect and its domain, or refuse.
 *
 * Two things can make `residential` wrong, and both are refused rather than quietly downgraded —
 * a rule that silently did something other than what it says is worse than an error:
 *  - an effect that does not let traffic out. Relaying a `block` would undo the block.
 *  - a domain where this organisation's firewall swaps in one of its keys. The swap cannot happen
 *    inside a tunnel the firewall cannot read, so the agent's call would fail with a placeholder.
 */
async function resolveExit(
  organizationId: string,
  exit: EgressExit | undefined,
  effect: EgressEffect,
  matchDomain: string | undefined,
): Promise<EgressExit> {
  if (exit !== "residential") return exit ?? "firewall";
  if (!residentialAllowed(effect)) {
    throw new ORPCError("BAD_REQUEST", {
      message: "A residential exit is only for rules that let traffic out. This one blocks or asks first.",
    });
  }
  if (matchDomain) await assertNoSwapOverlap(organizationId, matchDomain);
  return "residential";
}

/**
 * The same settling, for a patch.
 *
 * `asked` is the difference that matters: when the person is actively choosing residential (or
 * changing the domain under one), a bad combination is an error they should see. When they are
 * only renaming a rule that already had a stale combination, refusing would leave them unable to
 * edit it at all, so it is quietly put back on the firewall instead.
 */
async function resolveExitForPatch(
  organizationId: string,
  exit: EgressExit,
  effect: EgressEffect,
  matchDomain: string,
  asked: boolean,
): Promise<EgressExit> {
  if (exit !== "residential") return exit;
  if (!asked && !residentialAllowed(effect)) return "firewall";
  return resolveExit(organizationId, exit, effect, matchDomain);
}

/**
 * A rule may be scoped to a specific VM. The FK only proves the id exists — verify it
 * belongs to the caller's org so a manager can't attach rules to another org's VM id.
 */
async function assertVmInOrg(vmId: string, organizationId: string) {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId)),
    columns: { id: true },
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "VM not found" });
}

const MANAGED_RULE_LOCKED_MESSAGE =
  "This rule was added because a model provider or a channel is set up, and goes when it is removed. It can’t be changed or deleted.";

/**
 * Refuse any change to one of the brain's own rules, or to one added for a provider or a channel (`brain-rules.ts`). The page shows them
 * read-only; this is the guard that holds when something else calls the RPC. A missing rule is
 * left to the caller's own NOT_FOUND.
 */
async function assertNotBrainManaged(id: string, organizationId: string) {
  // The rules added for providers and channels are no rows: a change to one is refused, not "not found".
  if (id.startsWith(MANAGED_EGRESS_ID_PREFIX)) {
    throw new ORPCError("FORBIDDEN", { message: MANAGED_RULE_LOCKED_MESSAGE });
  }
  const [row] = await db
    .select({ vmId: egressRule.vmId, priority: egressRule.priority, role: vm.role })
    .from(egressRule)
    .leftJoin(vm, and(eq(vm.id, egressRule.vmId), eq(vm.organizationId, organizationId)))
    .where(and(eq(egressRule.id, id), eq(egressRule.organizationId, organizationId)))
    .limit(1);
  if (row?.vmId && row.role === "gbrain" && isBrainManagedRule(row, new Set([row.vmId]))) {
    throw new ORPCError("FORBIDDEN", { message: BRAIN_RULE_LOCKED_MESSAGE });
  }
}

const listEgressRules = authedProcedure.handler(
  async ({ context }): Promise<EgressRuleListItem[]> => loadEgressRules(context.session.organizationId),
);

const createEgressRule = authedProcedure
  .input(createEgressRuleInputSchema)
  .handler(async ({ context, input }): Promise<EgressRuleListItem> => {
    requireManage(context.session.memberRole);
    // Orders below 0 are refused by the schema: that is where the brain's managed rules live, so a
    // rule someone scopes to the brain always comes after them and cannot open what they block.
    if (input.vmId) await assertVmInOrg(input.vmId, context.session.organizationId);
    const exit = await resolveExit(context.session.organizationId, input.exit, input.effect, input.matchDomain);
    const [row] = await db
      .insert(egressRule)
      .values({
        id: cuid(),
        organizationId: context.session.organizationId,
        name: input.name,
        matchDomain: input.matchDomain,
        matchPath: input.matchPath ?? null,
        matchMethod: input.matchMethod ?? null,
        // A port only ever applies to `tunnel` rules (raw-TCP IP:port matching); never persist one
        // on a non-tunnel rule.
        matchPort: input.effect === "tunnel" ? (input.matchPort ?? null) : null,
        effect: input.effect,
        exit,
        // Kept whatever the exit ends up being: a rule that is put back on the firewall and later
        // sent residential again should not have quietly lost where it was meant to come out.
        exitCountry: normalizeCountry(input.exitCountry),
        priority: input.priority,
        enabled: input.enabled,
        vmId: input.vmId ?? null,
        // A relayed flow cannot be reviewed: the firewall never sees inside it. Enforced here and
        // not only in the dialog, so the two can never drift apart.
        aiReview: exit === "firewall" && input.aiReview && aiReviewAllowed(input.effect),
        // The note for the AI: an approval policy on an Ask rule, extra instructions on an Allow
        // rule under review. Nowhere else.
        aiPolicy: aiReviewAllowed(input.effect) && input.aiReview ? input.aiPolicy || null : null,
      })
      .returning();
    // A country on a rule is a country use, so an included exit still holding the credential
    // shape from before countries existed is taught the current one now, rather than failing the
    // rule closed later with nothing on screen to explain it.
    if (row.exitCountry && row.exit === "residential") {
      await ensureIncludedExitCarriesCountry(context.session.organizationId, {
        userId: context.session.userId,
        memberRole: context.session.memberRole,
      });
    }
    await emit({
      type: "egress.rule_created",
      organizationId: context.session.organizationId,
      actorUserId: context.session.userId,
      payload: { id: row.id, matchDomain: row.matchDomain, effect: row.effect },
    });
    return serialize(row);
  });

const updateEgressRule = authedProcedure
  .input(updateEgressRuleInputSchema)
  .handler(async ({ context, input }): Promise<EgressRuleListItem> => {
    requireManage(context.session.memberRole);
    const { id, ...patch } = input;
    await assertNotBrainManaged(id, context.session.organizationId);
    if (patch.vmId) await assertVmInOrg(patch.vmId, context.session.organizationId);

    // Read the current rule (org-scoped) so we can enforce the "port only on tunnel" invariant
    // against the EFFECTIVE effect (the patched one, or the existing one if effect isn't changing).
    const [current] = await db
      .select({ effect: egressRule.effect, exit: egressRule.exit, matchDomain: egressRule.matchDomain, aiReview: egressRule.aiReview })
      .from(egressRule)
      .where(and(eq(egressRule.id, id), eq(egressRule.organizationId, context.session.organizationId)))
      .limit(1);
    if (!current) throw new ORPCError("NOT_FOUND", { message: "Egress rule not found" });
    const effectiveEffect = (patch.effect ?? current.effect) as EgressEffect;
    // The exit is settled against the EFFECTIVE effect and domain, the same way the port is: a
    // patch that moves a residential rule to `block`, or widens it over a domain whose key the
    // firewall swaps, has to be judged on what the rule becomes, not on what it was.
    const effectiveExit = await resolveExitForPatch(
      context.session.organizationId,
      (patch.exit ?? current.exit) as EgressExit,
      effectiveEffect,
      patch.matchDomain ?? current.matchDomain,
      patch.exit !== undefined || patch.matchDomain !== undefined,
    );

    const set: Partial<Row> = {};
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.matchDomain !== undefined) set.matchDomain = patch.matchDomain;
    if (patch.matchPath !== undefined) set.matchPath = patch.matchPath ?? null;
    if (patch.matchMethod !== undefined) set.matchMethod = patch.matchMethod ?? null;
    if (patch.effect !== undefined) set.effect = patch.effect;
    if (effectiveExit !== current.exit) set.exit = effectiveExit;
    if (patch.exitCountry !== undefined) set.exitCountry = normalizeCountry(patch.exitCountry);
    if (patch.priority !== undefined) set.priority = patch.priority;
    if (patch.enabled !== undefined) set.enabled = patch.enabled;
    if (patch.vmId !== undefined) set.vmId = patch.vmId ?? null;
    // A port only belongs on a tunnel rule: keep it only if the effective effect is tunnel; clear
    // it otherwise — including when a port is patched onto an allow/block/ask rule.
    if (effectiveEffect !== "tunnel") set.matchPort = null;
    else if (patch.matchPort !== undefined) set.matchPort = patch.matchPort ?? null;
    // A relayed flow is never reviewed: there is nothing to show the model.
    if (!aiReviewAllowed(effectiveEffect) || effectiveExit === "residential") set.aiReview = false;
    else if (patch.aiReview !== undefined) set.aiReview = patch.aiReview;
    // The note only means something under review, and means something different on each effect:
    // instructions on an Allow rule, an approval policy on an Ask rule. A changed effect drops it
    // unless a new one comes with the change, so a note never quietly becomes a policy.
    const reviewed = set.aiReview ?? current.aiReview;
    if (!aiReviewAllowed(effectiveEffect) || !reviewed) set.aiPolicy = null;
    else if (patch.aiPolicy !== undefined) set.aiPolicy = patch.aiPolicy || null;
    else if (effectiveEffect !== current.effect) set.aiPolicy = null;

    const [row] = await db
      .update(egressRule)
      .set(set)
      .where(
        and(eq(egressRule.id, id), eq(egressRule.organizationId, context.session.organizationId)),
      )
      .returning();
    if (!row) throw new ORPCError("NOT_FOUND", { message: "Egress rule not found" });
    if (row.exitCountry && row.exit === "residential") {
      await ensureIncludedExitCarriesCountry(context.session.organizationId, {
        userId: context.session.userId,
        memberRole: context.session.memberRole,
      });
    }
    return serialize(row);
  });

const cycleEgressRuleEffect = authedProcedure
  .input(cycleEgressRuleEffectInputSchema)
  .handler(async ({ context, input }): Promise<EgressRuleListItem> => {
    requireManage(context.session.memberRole);
    await assertNotBrainManaged(input.id, context.session.organizationId);
    const [current] = await db
      .select()
      .from(egressRule)
      .where(
        and(
          eq(egressRule.id, input.id),
          eq(egressRule.organizationId, context.session.organizationId),
        ),
      )
      .limit(1);
    if (!current) throw new ORPCError("NOT_FOUND", { message: "Egress rule not found" });
    // `tunnel` is never reached by cycling; clicking a tunnel rule's effect cycles it back to the
    // safe default (allow) rather than staying in the uninspected hole.
    const next: EgressEffect =
      current.effect === "tunnel"
        ? "allow"
        : NEXT_EGRESS_EFFECT[current.effect as "allow" | "block" | "require_permission"];
    // The cycle never targets `tunnel`, so the result is always a non-tunnel effect → clear any
    // port (e.g. cycling a tunnel rule back to allow must not leave a dangling `:port`).
    // Cycling into an effect that cannot carry a residential exit puts the rule back on the
    // firewall rather than refusing the click: the person asked for the effect, not the exit, and
    // a one-click control must not be able to leave a block relaying traffic out uninspected.
    const exit: EgressExit = current.exit === "residential" && residentialAllowed(next) ? "residential" : "firewall";
    const [row] = await db
      .update(egressRule)
      .set({
        effect: next,
        exit,
        matchPort: null,
        ...(aiReviewAllowed(next) && exit === "firewall" ? {} : { aiReview: false }),
        // A note written for one effect is never carried to another (see updateEgressRule).
        aiPolicy: null,
      })
      .where(eq(egressRule.id, input.id))
      .returning();
    return serialize(row);
  });

const deleteEgressRule = authedProcedure
  .input(deleteEgressRuleInputSchema)
  .handler(async ({ context, input }): Promise<{ id: string }> => {
    requireManage(context.session.memberRole);
    await assertNotBrainManaged(input.id, context.session.organizationId);
    const [row] = await db
      .delete(egressRule)
      .where(
        and(
          eq(egressRule.id, input.id),
          eq(egressRule.organizationId, context.session.organizationId),
        ),
      )
      .returning({ id: egressRule.id });
    if (!row) throw new ORPCError("NOT_FOUND", { message: "Egress rule not found" });
    return { id: row.id };
  });

const getEgressAiSettings = authedProcedure.handler(
  async ({ context }): Promise<EgressAiView> => loadEgressAiView(context.session.organizationId, context.session.memberRole),
);

const updateEgressAiSettings = authedProcedure
  .input(updateEgressAiSettingsInputSchema)
  .handler(async ({ context, input }): Promise<EgressAiView> => saveEgressAiSettings(context.session.organizationId, context.session, input));

const updateEgressAiInstructions = authedProcedure
  .input(updateEgressAiInstructionsInputSchema)
  .handler(async ({ context, input }): Promise<EgressAiView> => saveEgressAiInstructions(context.session.organizationId, context.session, input));

/** Opens one agent's AI review history on the firewall (an enrolled browser only). */
const openAiReviewHistoryLink = authedProcedure
  .input(openAiReviewHistoryInputSchema)
  .handler(async ({ context, input }): Promise<{ url: string }> =>
    openAiReviewHistory(context.session.organizationId, { ...context.session, email: context.user.email ?? null }, input),
  );

const scanEgressNow = authedProcedure.handler(async ({ context }): Promise<{ id: string }> => requestAiScan(context.session.organizationId, context.session));

/** AI Log Review's false alarms (docs/features/ai-firewall-review.md#false-alarms). Any member can read them. */
const listAiFalseAlarmsProc = authedProcedure.handler(
  async ({ context }): Promise<{ falseAlarms: AiFalseAlarmItem[]; max: number }> => ({
    falseAlarms: await listAiFalseAlarms(context.session.organizationId),
    max: AI_FALSE_ALARMS_MAX,
  }),
);

const addAiFalseAlarmProc = authedProcedure
  .input(addAiFalseAlarmInputSchema)
  .handler(async ({ context, input }) => addAiFalseAlarm(context.session.organizationId, context.session, input));

const removeAiFalseAlarmProc = authedProcedure
  .input(removeAiFalseAlarmInputSchema)
  .handler(async ({ context, input }) => removeAiFalseAlarm(context.session.organizationId, context.session, input));

export const egressRouter = {
  getEgressAiSettings,
  updateEgressAiSettings,
  updateEgressAiInstructions,
  openAiReviewHistory: openAiReviewHistoryLink,
  scanEgressNow,
  listAiFalseAlarms: listAiFalseAlarmsProc,
  addAiFalseAlarm: addAiFalseAlarmProc,
  removeAiFalseAlarm: removeAiFalseAlarmProc,
  listEgressRules,
  createEgressRule,
  updateEgressRule,
  cycleEgressRuleEffect,
  deleteEgressRule,
};
