import { ORPCError } from "@orpc/server";
import { authedProcedure } from "@/lib/orpc";
import { hasPermission } from "@/lib/permissions";
import { egressSeries, firewallOverview, liveRequests } from "./firewall-stats.server";
import { firewallLiveInputSchema, firewallOverviewInputSchema, firewallTrafficInputSchema } from "./firewall-stats.schema";

/**
 * The Firewall page's Overview tab. Owners and admins, as the page itself; every query is scoped
 * to the session's organization.
 */
function orgOf(session: { organizationId: string; memberRole?: string | null }): string {
  if (!hasPermission(session.memberRole as Parameters<typeof hasPermission>[0], "manageFirewall")) {
    throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  }
  return session.organizationId;
}

const overview = authedProcedure.input(firewallOverviewInputSchema).handler(async ({ input, context }) => {
  return firewallOverview({ organizationId: orgOf(context.session), range: input.range, timeZone: input.timeZone, withLive: input.withLive });
});

const traffic = authedProcedure.input(firewallTrafficInputSchema).handler(async ({ input, context }) => {
  return { range: input.range, points: await egressSeries({ organizationId: orgOf(context.session), range: input.range }) };
});

const live = authedProcedure.input(firewallLiveInputSchema).handler(async ({ input, context }) => {
  return liveRequests({ organizationId: orgOf(context.session), after: input.after ? new Date(input.after) : undefined });
});

export const firewallStatsRouter = { overview, traffic, live };
