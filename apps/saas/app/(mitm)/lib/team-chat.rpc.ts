import { authedProcedure } from "@/lib/orpc";
import { teamChatChangeSchema, teamChatConfirmSchema } from "./team-chat.schema";
import { teamChatOverviewInputSchema } from "./team-chat-stats.schema";
import { readTeamChatOverview } from "./team-chat-stats.server";
import { cancelTeamChat, confirmTeamChat, disableTeamChat, enableTeamChat, getTeamChat, getTeamChatChange, openTeamChat } from "./team-chat.server";

/** Team chat (docs/features/team-chat.md). Permissions are checked in `team-chat.server.ts`. */
const actor = (s: { userId: string; memberRole?: string | null }) => ({ userId: s.userId, memberRole: s.memberRole ?? "" });

export const teamChatRouter = {
  overview: authedProcedure
    .input(teamChatOverviewInputSchema)
    .handler(({ context: { session: s }, input }) => readTeamChatOverview(s.organizationId, actor(s), input.timeZone)),
  get: authedProcedure.handler(({ context: { session: s } }) => getTeamChat(s.organizationId, actor(s))),
  getChange: authedProcedure.input(teamChatChangeSchema).handler(({ context: { session: s }, input }) => getTeamChatChange(s.organizationId, actor(s), input.changeId)),
  enable: authedProcedure.handler(({ context: { session: s } }) => enableTeamChat(s.organizationId, actor(s))),
  confirm: authedProcedure
    .input(teamChatConfirmSchema)
    .handler(({ context: { session: s }, input }) => confirmTeamChat(s.organizationId, actor(s), input.changeId, input.code)),
  cancel: authedProcedure.input(teamChatChangeSchema).handler(({ context: { session: s }, input }) => cancelTeamChat(s.organizationId, actor(s), input.changeId)),
  disable: authedProcedure.handler(({ context: { session: s } }) => disableTeamChat(s.organizationId, actor(s))),
  open: authedProcedure.handler(({ context: { session: s, user } }) =>
    openTeamChat(s.organizationId, { ...actor(s), email: user.email ?? null, name: user.name ?? null }),
  ),
};
