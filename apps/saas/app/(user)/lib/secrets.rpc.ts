import { authedProcedure } from "@/lib/orpc";
import { secretInput, secretChangeId, secretConfirm } from "./secrets.schema";
import {
  readSecrets,
  secretAgents,
  changeSecret,
  secretStatus,
  confirmSecret,
} from "./secrets.server";
export const secretsRouter = {
  list: authedProcedure.handler(({ context: { session } }) =>
    readSecrets(session),
  ),
  agents: authedProcedure.handler(({ context: { session } }) =>
    secretAgents(session),
  ),
  change: authedProcedure
    .input(secretInput)
    .handler(({ context: { session }, input }) => changeSecret(session, input)),
  status: authedProcedure
    .input(secretChangeId)
    .handler(({ context: { session }, input }) =>
      secretStatus(session, input.changeId),
    ),
  confirm: authedProcedure
    .input(secretConfirm)
    .handler(({ context: { session }, input }) =>
      confirmSecret(session, input.changeId, input.code),
    ),
  cancel: authedProcedure
    .input(secretChangeId)
    .handler(({ context: { session }, input }) =>
      confirmSecret(session, input.changeId),
    ),
};
