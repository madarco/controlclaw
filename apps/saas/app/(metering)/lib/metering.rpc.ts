import { authedProcedure } from "@/lib/orpc";
import { db } from "@/lib/db";
import { event } from "@/lib/db/schema/events";
import { agentActivity } from "@/lib/db/schema/activity";
import { and, count, eq, gte, inArray } from "drizzle-orm";
import { notBoxOwnCall } from "@/app/(activity)/lib/stats.server";
import { monthCount } from "@/app/(mitm)/lib/firewall-stats.server";
import { monthStart } from "@/app/(mitm)/lib/firewall-stats";
import {
  PERMISSION_EVENT_TYPES,
  firewallUsageSchema,
  usageStatsSchema,
  type FirewallUsage,
  type UsageStats,
} from "./metering.schema";

/**
 * "Firewall requests" = permission decisions (the `event` table) plus every outbound request the
 * org proxy saw (`agent_activity`, source egress). An egress `require_permission` shows up in
 * both (a `permission.created` event and an `asked` row); that small overlap is accepted, the
 * two logs answer different questions and asked rows are rare next to traffic.
 */
async function countNetwork(organizationId: string, since: Date) {
  const rows = await db
    .select({ status: agentActivity.status, c: count() })
    .from(agentActivity)
    .where(
      and(
        eq(agentActivity.organizationId, organizationId),
        eq(agentActivity.source, "egress"),
        gte(agentActivity.occurredAt, since),
        notBoxOwnCall(),
      ),
    )
    .groupBy(agentActivity.status);
  let allowed = 0;
  let blocked = 0;
  let asked = 0;
  for (const r of rows) {
    const n = Number(r.c);
    if (r.status === "allowed") allowed = n;
    else if (r.status === "blocked") blocked = n;
    else if (r.status === "asked") asked = n;
  }
  return { allowed, blocked, asked, total: allowed + blocked + asked };
}

export async function runGetUsageStats(organizationId: string): Promise<UsageStats> {
  const startOfToday = new Date();
  startOfToday.setUTCHours(0, 0, 0, 0);

  const [rows, network] = await Promise.all([
    db
      .select({ type: event.type, c: count() })
      .from(event)
      .where(
        and(
          eq(event.organizationId, organizationId),
          gte(event.createdAt, startOfToday),
          inArray(event.type, [...PERMISSION_EVENT_TYPES]),
        ),
      )
      .groupBy(event.type),
    countNetwork(organizationId, startOfToday),
  ]);

  let approved = 0;
  let denied = 0;
  let created = 0;
  for (const r of rows) {
    const n = Number(r.c);
    if (r.type === "permission.approved") approved = n;
    else if (r.type === "permission.denied") denied = n;
    else if (r.type === "permission.created") created = n;
  }

  const allowedTotal = approved + network.allowed;
  const blockedTotal = denied + network.blocked;
  const decided = allowedTotal + blockedTotal;
  const allowRate = decided === 0 ? null : Math.round((allowedTotal / decided) * 100);

  return {
    requestsToday: approved + denied + created + network.total,
    blockedToday: blockedTotal,
    allowRate,
  };
}

/**
 * Requests this month. The network part comes from the `egress_hourly` rollup, as the Firewall
 * page's "This month" does: routine rows are pruned after ROUTINE_ACTIVITY_RETENTION_DAYS, and the
 * rollup still counts them.
 */
export async function runGetFirewallUsage(organizationId: string, now = new Date()): Promise<FirewallUsage> {
  const startOfMonth = monthStart(now);

  const [permissions, network] = await Promise.all([
    db
      .select({ c: count() })
      .from(event)
      .where(
        and(
          eq(event.organizationId, organizationId),
          gte(event.createdAt, startOfMonth),
          inArray(event.type, [...PERMISSION_EVENT_TYPES]),
        ),
      ),
    monthCount({ organizationId, now }),
  ]);

  return { requestsThisMonth: Number(permissions[0]?.c ?? 0) + network };
}

const getUsageStats = authedProcedure
  .output(usageStatsSchema)
  .handler(({ context }): Promise<UsageStats> => runGetUsageStats(context.session.organizationId));

const getFirewallUsage = authedProcedure
  .output(firewallUsageSchema)
  .handler(({ context }): Promise<FirewallUsage> =>
    runGetFirewallUsage(context.session.organizationId),
  );

export const meteringRouter = {
  getUsageStats,
  getFirewallUsage,
};
