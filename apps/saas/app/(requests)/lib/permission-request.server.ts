import "server-only";
import { and, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { emit } from "@/lib/events";
import { evaluateRules, type EvaluateResult } from "@/app/(security)/lib/security-engine";
import { EFFECT_TO_STATUS, STATUS_TO_EVENT } from "@/app/(security)/lib/security.schema";
import { bumpRuleHourly } from "@/app/(security)/lib/rule-metrics.server";
import { hitFromPermission } from "@/app/(security)/lib/rule-metrics";
import { permissionBus } from "./permission-bus";
import type { DetailRow, PermissionKind } from "./requests.schema";

/**
 * One place that creates and settles permission requests, shared by the console RPCs and the
 * two box bridges (proxy egress, OpenClaw approvals). The firewall checks the Auto approve rules
 * and sends its verdict with the request; otherwise (an older firewall, or an agent from before
 * them) the console checks its copy here. A matching rule decides it on the spot and the caller learns the status
 * from the return value.
 */

/** A firewall rule the console's copy does not have yet (it is read again from the beat). */
const UNKNOWN_RULE = "A rule on your firewall";

/**
 * What the firewall's Auto approve rules said: Allow or Block answered there (`decided`), or Ask
 * (`checked`), with the rule that did, if one did.
 */

export type FirewallVerdict = {
  effect: "allow" | "ask" | "block";
  ruleId: string | null;
  ruleName: string | null;
};

export type PermissionRow = typeof permissionRequest.$inferSelect;
export type TerminalStatus = "approved" | "denied" | "expired";
export type ResolvedBy = "user" | "rule" | "openclaw" | "system";

export type CreatePermissionRequestInput = {
  vmId?: string | null;
  /** An app call: the agent the firewall raised it for, which Auto approve rules scoped to an agent match on. */
  agentVmId?: string | null;
  actorUserId?: string | null;
  kind: PermissionKind;
  title: string;
  detail?: DetailRow[];
  rule?: string | null;
  expiresAt?: Date | null;
  /** Id on the box that raised it; makes retries idempotent. */
  externalId?: string | null;
  /** Free-form tag for the event log (`egress`, `openclaw`, `console`). */
  source?: string;
  /** Set when the firewall's inline AI review, not a rule, held the request. */
  raisedBy?: "ai";
  /** `settings_change` only: the structured change the card draws its diff from. */
  proposal?: Record<string, unknown> | null;
  /** From the firewall only: its rules already decided, so the console's copy is not read. */
  verdict?: FirewallVerdict | null;
};

export type CreatePermissionRequestResult = {
  row: PermissionRow;
  matchedRule: { id: string; name: string } | null;
  /** True when a request with the same externalId already existed; `row` is that one. */
  deduped: boolean;
};

async function findByExternalId(organizationId: string, externalId: string): Promise<PermissionRow | undefined> {
  return db.query.permissionRequest.findFirst({
    where: and(eq(permissionRequest.organizationId, organizationId), eq(permissionRequest.externalId, externalId)),
  });
}

const ASK: EvaluateResult = { effect: "ask", matchedRule: null };

async function decide(organizationId: string, input: CreatePermissionRequestInput, personOnly: boolean): Promise<EvaluateResult> {
  if (personOnly) return ASK;
  const v = input.verdict;
  // A rule the console's copy does not have yet still answered on the firewall: the card says so.
  if (v) return { effect: v.effect, matchedRule: v.ruleId ? { id: v.ruleId, name: v.ruleName ?? UNKNOWN_RULE } : null };
  // No verdict: a firewall that does not keep the rules, or an agent from before them that asks the
  // console itself. Once the firewall keeps them, `security_rule` is the copy of its list the console
  // last read (`mirrorAutoApproveRules`).
  return evaluateRules({ organizationId, kind: input.kind, title: input.title, vmId: input.agentVmId ?? input.vmId ?? null });
}

export async function runCreatePermissionRequest(
  organizationId: string,
  input: CreatePermissionRequestInput,
  opts: { actorUserId?: string | null } = {},
): Promise<CreatePermissionRequestResult> {
  if (input.externalId) {
    const existing = await findByExternalId(organizationId, input.externalId);
    if (existing) return { row: existing, matchedRule: null, deduped: true };
  }

  // An agent's request to change its own settings is always a person's decision: no rule may
  // approve it, or "always allow agent X to change its firewall" would be one click away
  // (docs/plans/controlplane-mcp.md §6.3). The same goes for what somebody asked the agent in a
  // meeting: its title is the agent's own sentence about untrusted speech, so no rule may match it.
  const personOnly = input.kind === "settings_change" || input.kind === "meeting_request";
  const { effect, matchedRule } = await decide(organizationId, input, personOnly);
  const status = EFFECT_TO_STATUS[effect];

  const id = cuid();
  const values = {
    id,
    organizationId,
    vmId: input.vmId ?? null,
    actorUserId: input.actorUserId ?? null,
    kind: input.kind,
    title: input.title,
    detail: input.detail ?? [],
    rule: matchedRule?.name ?? input.rule ?? null,
    ruleId: matchedRule?.id ?? null,
    externalId: input.externalId ?? null,
    status,
    // Decided on the spot only by a rule (the console's or the firewall's verdict).
    resolvedBy: status === "pending" ? null : "rule",
    expiresAt: input.expiresAt ?? null,
    proposal: input.proposal ?? null,
  };
  const inserted = input.externalId
    ? await db
        .insert(permissionRequest)
        .values(values)
        .onConflictDoNothing({
          target: [permissionRequest.organizationId, permissionRequest.externalId],
        })
        .returning()
    : await db.insert(permissionRequest).values(values).returning();
  const row = inserted[0];
  if (!row) {
    // Lost a race with the same box retrying: the other insert won.
    const existing = await findByExternalId(organizationId, input.externalId!);
    if (!existing) throw new Error("Failed to create permission request");
    return { row: existing, matchedRule: null, deduped: true };
  }

  // The Auto approve counts (docs/plans/rule-metrics.md): the rule that answered, or "Every other
  // request" when it went to a person. A request no rule may answer is not theirs to count.
  // An integration call that asks is the Integrations rule's, counted there, unless a rule here answered it.
  if (!personOnly && (input.kind !== "app_call" || matchedRule)) {
    await bumpRuleHourly(db, organizationId, [hitFromPermission({ vmId: input.agentVmId ?? input.vmId ?? null, at: row.createdAt, ruleId: matchedRule?.id ?? null, ruleName: input.verdict ? input.verdict.ruleName : (matchedRule?.name ?? null), effect })]).catch((err) =>
      console.error("[rule-metrics] auto approve count failed", err),
    );
  }

  await emit({
    type: STATUS_TO_EVENT[status],
    organizationId,
    actorUserId: opts.actorUserId ?? null,
    payload: {
      id,
      kind: input.kind,
      title: input.title,
      vmId: input.vmId ?? null,
      auto: matchedRule !== null,
      matchedRuleId: matchedRule?.id ?? null,
      resolvedBy: matchedRule ? "rule" : "user",
      source: input.source ?? "console",
      ...(input.raisedBy ? { raisedBy: input.raisedBy } : {}),
    },
  });
  if (status === "pending") permissionBus.publish(organizationId, { type: "created", id });
  else permissionBus.publish(organizationId, { type: "resolved", id, status });

  return { row, matchedRule, deduped: false };
}

/**
 * Settle a pending request. Returns null when it is not pending (already decided, unknown, or
 * another org's). `by` says who decided: a person in the console, a rule, OpenClaw's own UI or
 * its expiry, or the expiry sweep.
 */
export async function runResolvePermissionRequest(
  organizationId: string,
  target: { id: string } | { externalId: string },
  status: TerminalStatus,
  by: {
    resolvedBy: ResolvedBy;
    actorUserId?: string | null;
    rule?: { id: string; name: string } | null;
  },
): Promise<PermissionRow | null> {
  const match =
    "id" in target ? eq(permissionRequest.id, target.id) : eq(permissionRequest.externalId, target.externalId);
  const set: Partial<PermissionRow> = { status, resolvedBy: by.resolvedBy };
  // The rule that settled it, both name and id: a row an Ask rule raised keeps no other rule's id.
  if (by.rule) {
    set.rule = by.rule.name;
    set.ruleId = by.rule.id;
  }
  const [updated] = await db
    .update(permissionRequest)
    .set(set)
    .where(and(match, eq(permissionRequest.organizationId, organizationId), eq(permissionRequest.status, "pending")))
    .returning();
  if (!updated) return null;

  await emit({
    type: STATUS_TO_EVENT[status],
    organizationId,
    actorUserId: by.actorUserId ?? null,
    payload: {
      id: updated.id,
      kind: updated.kind,
      title: updated.title,
      vmId: updated.vmId,
      auto: by.resolvedBy !== "user",
      matchedRuleId: by.rule?.id ?? null,
      resolvedBy: by.resolvedBy,
    },
  });
  permissionBus.publish(organizationId, {
    type: "resolved",
    id: updated.id,
    status,
  });
  return updated;
}
