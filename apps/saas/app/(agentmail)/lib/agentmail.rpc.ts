import { authedProcedure } from "@/lib/orpc";
import { agentmailInput } from "./agentmail.schema";
import { getAgentMail, changeAgentMail } from "./agentmail.server";
export const agentmailRouter = {
  get: authedProcedure.handler(({ context: { session } }) =>
    getAgentMail(
      session.organizationId,
      session.memberRole ?? "",
      session.userId,
    ),
  ),
  change: authedProcedure
    .input(agentmailInput)
    .handler(({ context: { session }, input }) =>
      changeAgentMail(
        session.organizationId,
        { userId: session.userId, memberRole: session.memberRole ?? "" },
        input,
      ),
    ),
};
