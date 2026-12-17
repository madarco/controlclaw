import { ORPCError } from "@orpc/server";
import { authedProcedure } from "@/lib/orpc";
import { hasPermission } from "@/lib/permissions";
import { orgReportsListSchema } from "./support-reports.schema";
import { listOrgReports } from "./support-reports.server";

export const supportReportsRouter = {
  /** What the organization's agents reported to ControlClaw, newest activity first. Owners and admins. */
  list: authedProcedure.input(orgReportsListSchema).handler(async ({ input, context }) => {
    if (!hasPermission(context.session.memberRole, "viewBugReports")) throw new ORPCError("FORBIDDEN");
    return { reports: await listOrgReports(context.session.organizationId, input.vmId) };
  }),
};
