import { ORPCError } from "@orpc/server";
import { authedProcedure } from "@/lib/orpc";
import { hasPermission } from "@/lib/permissions";
import { problemSettingsUpdateSchema, problemsListSchema } from "./problems.schema";
import { getProblemSettings, listProblems, setProblemEmails } from "./problems.server";
import { emit } from "@/lib/events";

export const problemsRouter = {
  /** Open problems, worst first; one agent's (and the organization's own) when `vmId` is given. Every member may read them. */
  list: authedProcedure.input(problemsListSchema).handler(async ({ input, context }) => {
    if (!hasPermission(context.session.memberRole, "viewAgents")) throw new ORPCError("FORBIDDEN");
    return listProblems(context.session.organizationId, { vmId: input.vmId });
  }),
  /** Whether owners and admins are emailed about new problems. */
  settings: authedProcedure.handler(async ({ context }) => {
    if (!hasPermission(context.session.memberRole, "viewAgents")) throw new ORPCError("FORBIDDEN");
    return getProblemSettings(context.session.organizationId);
  }),
  /**
   * Turns the daily email on or off. Owners and admins, no confirmation code: it stops nothing an
   * agent does (docs/features/problems.md).
   */
  updateSettings: authedProcedure.input(problemSettingsUpdateSchema).handler(async ({ input, context }) => {
    if (!hasPermission(context.session.memberRole, "manageAgents")) throw new ORPCError("FORBIDDEN");
    const view = await setProblemEmails(context.session.organizationId, input.emails);
    await emit({ type: "problems.emails", organizationId: context.session.organizationId, actorUserId: context.session.userId, payload: { emails: input.emails } });
    return view;
  }),
};
