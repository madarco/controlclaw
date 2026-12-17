import { authedProcedure } from "@/lib/orpc";
import { healthStepSchema, healthVmSchema } from "./health.schema";
import { runAgentHealth, runAgentResources, runHealthStep } from "./health.server";
import { resourceSeries } from "./resource-history.server";

const actor = (s: { userId: string; memberRole?: string | null }) => ({ userId: s.userId, memberRole: s.memberRole ?? "" });

export const healthRouter = {
  /** The quick status on an agent's Doctor tab. */
  agent: authedProcedure.input(healthVmSchema).handler(async ({ input, context }) => runAgentHealth(context.session.organizationId, actor(context.session), input.vmId)),
  /** CPU, memory and disk for the meters on an agent's Home tab. */
  resources: authedProcedure.input(healthVmSchema).handler(async ({ input, context }) => runAgentResources(context.session.organizationId, input.vmId)),
  /** CPU and memory over the last 24 hours, for the cards on an agent's Home tab. */
  resourceHistory: authedProcedure.input(healthVmSchema).handler(async ({ input, context }) => resourceSeries(context.session.organizationId, input.vmId)),
  /** One step of the Check dialog. */
  step: authedProcedure.input(healthStepSchema).handler(async ({ input, context }) => runHealthStep(context.session.organizationId, actor(context.session), input)),
};
