import "server-only";
import { ORPCError } from "@orpc/server";
import { and, count, desc, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db, cuid } from "@/lib/db";
import { aiFalseAlarm } from "@/lib/db/schema/mitm";
import { agentActivity } from "@/lib/db/schema/activity";
import { aiFindingReview } from "@/lib/db/schema/ai-finding-review";
import { user } from "@/lib/db/schema/auth";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { emit } from "@/lib/events";
import {
  AI_FALSE_ALARMS_MAX,
  addAiFalseAlarmInputSchema,
  removeAiFalseAlarmInputSchema,
  type AiFalseAlarmItem,
  type AiFindingCategory,
} from "./egress-ai.schema";

/**
 * False alarms of AI Log Review (apps/saas/docs/features/ai-firewall-review.md#false-alarms).
 *
 * A person presses False alarm on a finding: the host and the finding's kind of problem are saved
 * for that agent or for every agent, the findings it covers are marked (`detail.falseAlarm`, so
 * Activity says so and the Overview leaves them out), and the newest `AI_FALSE_ALARMS_MAX` go to the
 * firewall with the AI settings, where the review and the scan hand them to the model as a hint.
 *
 * No confirmation code: the review only reports, to the console, which already decides what
 * Activity shows. A console that had been taken over gains nothing from marking a false alarm.
 */

type Actor = { userId: string; memberRole: string };

function requireManage(memberRole: string) {
  if (!hasPermission(memberRole as MemberRole, "manageEgressRules")) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
}

/** Every false alarm of the organization, newest first, with the names the list shows. */
export async function listAiFalseAlarms(organizationId: string, opts: { forAgent?: string } = {}): Promise<AiFalseAlarmItem[]> {
  const rows = await db
    .select({
      a: aiFalseAlarm,
      agentName: vm.name,
      agentMeta: vmConfig.metadata,
      createdBy: sql<string | null>`coalesce(nullif(${user.name}, ''), ${user.email})`,
    })
    .from(aiFalseAlarm)
    .leftJoin(vm, and(eq(vm.id, aiFalseAlarm.vmId), eq(vm.organizationId, aiFalseAlarm.organizationId)))
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .leftJoin(user, eq(user.id, aiFalseAlarm.createdByUserId))
    .where(
      and(
        eq(aiFalseAlarm.organizationId, organizationId),
        opts.forAgent ? or(isNull(aiFalseAlarm.vmId), eq(aiFalseAlarm.vmId, opts.forAgent)) : undefined,
      ),
    )
    .orderBy(desc(aiFalseAlarm.createdAt), desc(aiFalseAlarm.id));
  return rows.map((r) => ({
    id: r.a.id,
    host: r.a.host,
    category: r.a.category as AiFindingCategory,
    vmId: r.a.vmId,
    agentName: r.a.vmId ? ((r.agentMeta as { displayName?: string } | null)?.displayName || r.agentName) : null,
    note: r.a.note,
    createdAt: r.a.createdAt.toISOString(),
    createdBy: r.createdBy,
  }));
}

/** What the firewall gets in the `ai` block: the newest ones, without the note or who marked them. */
export async function firewallFalseAlarms(organizationId: string): Promise<Array<{ host: string; category: string; vm_id: string | null }>> {
  const rows = await db
    .select({ host: aiFalseAlarm.host, category: aiFalseAlarm.category, vmId: aiFalseAlarm.vmId })
    .from(aiFalseAlarm)
    .where(eq(aiFalseAlarm.organizationId, organizationId))
    .orderBy(desc(aiFalseAlarm.createdAt), desc(aiFalseAlarm.id))
    .limit(AI_FALSE_ALARMS_MAX);
  return rows.map((r) => ({ host: r.host, category: r.category, vm_id: r.vmId }));
}

/** How far back the investigation's dismissals go to the firewall: the window a verdict is reused in. */
export const RECENT_DISMISSALS_HOURS = 24;

/**
 * What the firewall gets as `recent_dismissals`: each host and kind of problem an investigation that
 * really ran (not a reused verdict, so the day counts from it) dismissed for an agent in the last
 * day, newest first, at most `AI_FALSE_ALARMS_MAX` (`cc_llm::FalseAlarm`). Like a false alarm, only a
 * finding that named one host, not a possible data exfiltration, and not one kept for a hard sign
 * or confirmed by a later investigation. The first pass reads it as a hint, so it stops raising the same finding every few
 * minutes (docs/features/ai-firewall-review.md).
 */
export async function firewallRecentDismissals(organizationId: string): Promise<Array<{ host: string; category: string; vm_id: string }>> {
  const rows = await db
    .select({ vmId: aiFindingReview.vmId, status: aiFindingReview.status, emailAnyway: aiFindingReview.emailAnyway, detail: agentActivity.detail })
    .from(aiFindingReview)
    .innerJoin(agentActivity, eq(agentActivity.id, aiFindingReview.activityId))
    .where(
      and(
        eq(aiFindingReview.organizationId, organizationId),
        inArray(aiFindingReview.status, ["dismissed", "confirmed", "uncertain"]),
        gt(aiFindingReview.steps, 0),
        sql`${aiFindingReview.vmId} is not null`,
        sql`jsonb_typeof(${agentActivity.detail}->'hosts') = 'array'`,
        sql`jsonb_array_length(${agentActivity.detail}->'hosts') = 1`,
        // A possible upload is investigated each time (`NEVER_REUSED`), so the review is not told to drop it.
        sql`${agentActivity.detail}->>'category' <> 'data_exfiltration'`,
        sql`${aiFindingReview.finishedAt} > now() - make_interval(hours => ${RECENT_DISMISSALS_HOURS})`,
      ),
    )
    .orderBy(desc(aiFindingReview.finishedAt))
    .limit(500);
  const out: Array<{ host: string; category: string; vm_id: string }> = [];
  // The newest verdict on an agent, host and kind decides.
  const seen = new Set<string>();
  for (const r of rows) {
    const category = typeof r.detail.category === "string" ? r.detail.category : null;
    const host = typeof (r.detail.hosts as unknown[])[0] === "string" ? ((r.detail.hosts as string[])[0]!).trim().toLowerCase() : null;
    if (!category || !host || !r.vmId) continue;
    const key = `${r.vmId} ${category} ${host}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (r.status !== "dismissed" || r.emailAnyway) continue;
    out.push({ host, category, vm_id: r.vmId });
    if (out.length >= AI_FALSE_ALARMS_MAX) break;
  }
  return out;
}

/**
 * The findings one false alarm covers: same kind of problem, the host as the only host, on its
 * agent (or any agent). A finding that named several hosts is left alone, since the others were
 * not marked.
 */
function covered(a: { organizationId: string; host: string; category: string; vmId: string | null }) {
  return and(
    eq(agentActivity.organizationId, a.organizationId),
    eq(agentActivity.source, "ai_review"),
    sql`${agentActivity.detail}->>'category' = ${a.category}`,
    sql`jsonb_typeof(${agentActivity.detail}->'hosts') = 'array'`,
    sql`jsonb_array_length(${agentActivity.detail}->'hosts') = 1`,
    sql`lower(${agentActivity.detail}->'hosts'->>0) = ${a.host}`,
    a.vmId ? eq(agentActivity.vmId, a.vmId) : undefined,
  );
}

/**
 * Mark a host and kind of problem as a false alarm. Saving the same one again keeps the first and
 * marks any newer findings it covers. An agent's request for one runs this as the person who approved it.
 */
export async function addAiFalseAlarm(
  organizationId: string,
  actor: Actor,
  raw: z.input<typeof addAiFalseAlarmInputSchema>,
): Promise<{ id: string; dismissed: number }> {
  requireManage(actor.memberRole);
  const input = addAiFalseAlarmInputSchema.parse(raw);
  if (input.vmId) {
    const [agent] = await db
      .select({ id: vm.id })
      .from(vm)
      .where(and(eq(vm.id, input.vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")))
      .limit(1);
    if (!agent) throw new ORPCError("NOT_FOUND", { message: "Agent not found" });
  }
  const same = and(
    eq(aiFalseAlarm.organizationId, organizationId),
    eq(aiFalseAlarm.host, input.host),
    eq(aiFalseAlarm.category, input.category),
    input.vmId ? eq(aiFalseAlarm.vmId, input.vmId) : isNull(aiFalseAlarm.vmId),
  );
  let [row] = await db.select({ id: aiFalseAlarm.id }).from(aiFalseAlarm).where(same).limit(1);
  if (!row) {
    const [{ n }] = await db.select({ n: count() }).from(aiFalseAlarm).where(eq(aiFalseAlarm.organizationId, organizationId));
    if (n >= AI_FALSE_ALARMS_MAX)
      throw new ORPCError("BAD_REQUEST", { message: `You have ${AI_FALSE_ALARMS_MAX} false alarms, the most there can be. Remove one first.` });
    [row] = await db
      .insert(aiFalseAlarm)
      .values({
        id: cuid(),
        organizationId,
        host: input.host,
        category: input.category,
        vmId: input.vmId,
        createdByUserId: actor.userId,
        note: input.note,
      })
      .onConflictDoNothing()
      .returning({ id: aiFalseAlarm.id });
    // Two presses raced: the other one saved it.
    if (!row) [row] = await db.select({ id: aiFalseAlarm.id }).from(aiFalseAlarm).where(same).limit(1);
    if (!row) throw new ORPCError("CONFLICT", { message: "Couldn’t save the false alarm. Try again." });
  }
  const marked = await db
    .update(agentActivity)
    .set({ detail: sql`${agentActivity.detail} || jsonb_build_object('falseAlarm', ${row.id}::text)` })
    .where(and(covered({ organizationId, ...input }), sql`not (${agentActivity.detail} ? 'falseAlarm')`))
    .returning({ id: agentActivity.id });
  await emit({
    type: "egress.ai_false_alarm_added",
    organizationId,
    actorUserId: actor.userId,
    payload: {
      falseAlarmId: row.id,
      host: input.host,
      category: input.category,
      vmId: input.vmId,
      dismissed: marked.length,
    },
  });
  return { id: row.id, dismissed: marked.length };
}

/**
 * Remove a false alarm: the firewall stops passing it to the model within a minute, and the
 * findings it had closed show as open again. With `vmId`, only one for that agent (an agent removing
 * its own: one for every agent is not its to remove).
 */
export async function removeAiFalseAlarm(organizationId: string, actor: Actor, raw: z.input<typeof removeAiFalseAlarmInputSchema>): Promise<{ id: string; restored: number }> {
  requireManage(actor.memberRole);
  const input = removeAiFalseAlarmInputSchema.parse(raw);
  const [row] = await db
    .delete(aiFalseAlarm)
    .where(and(eq(aiFalseAlarm.id, input.id), eq(aiFalseAlarm.organizationId, organizationId), input.vmId ? eq(aiFalseAlarm.vmId, input.vmId) : undefined))
    .returning();
  if (!row)
    throw new ORPCError("NOT_FOUND", { message: input.vmId ? "No false alarm with that id for that agent." : "False alarm not found" });
  const restored = await db
    .update(agentActivity)
    .set({ detail: sql`${agentActivity.detail} - 'falseAlarm'` })
    .where(and(eq(agentActivity.organizationId, organizationId), eq(agentActivity.source, "ai_review"), sql`${agentActivity.detail}->>'falseAlarm' = ${row.id}`))
    .returning({ id: agentActivity.id });
  await emit({
    type: "egress.ai_false_alarm_removed",
    organizationId,
    actorUserId: actor.userId,
    payload: { falseAlarmId: row.id, host: row.host, category: row.category, vmId: row.vmId, restored: restored.length },
  });
  return { id: row.id, restored: restored.length };
}

