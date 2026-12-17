import { authedProcedure } from "@/lib/orpc";
import { agentStatsInputSchema, timelineFor } from "./agent-stats";
import { agentCards, agentTimeline } from "./agent-stats.server";
import { agentDoingNow, agentLastActions } from "./agent-now.server";
import { agentScreenThumb } from "@/app/(agents)/lib/screen-thumb.server";

export const agentStatsRouter = {
  /** Requests today and Blocked today on an agent's Home tab. */
  cards: authedProcedure.input(agentStatsInputSchema).handler(async ({ input, context }) => agentCards(context.session.organizationId, input.vmId, input.timeZone)),
  /** The Last 12 hours timeline on an agent's Home tab. Run titles for owners and admins only. */
  timeline: authedProcedure
    .input(agentStatsInputSchema)
    .handler(async ({ input, context }) => timelineFor(await agentTimeline(context.session.organizationId, input.vmId), context.session.memberRole)),
  /** Doing now: a live read of the agent, every 5 s while the Home tab is open. Nothing is stored. The request's text for owners and admins only. */
  now: authedProcedure.input(agentStatsInputSchema).handler(async ({ input, context }) => agentDoingNow(context.session.organizationId, input.vmId, context.session.memberRole)),
  /** The 320 px picture of the agent's screen on its card and Home tab, every 30 s. Not stored. */
  screen: authedProcedure.input(agentStatsInputSchema).handler(async ({ input, context }) => agentScreenThumb(context.session.organizationId, input.vmId)),
  /** Last actions: the newest tool calls and requests, with open permission requests on top. */
  lastActions: authedProcedure.input(agentStatsInputSchema).handler(async ({ input, context }) => agentLastActions(context.session.organizationId, input.vmId)),
};
