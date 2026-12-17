import { authedProcedure } from "@/lib/orpc";
import { loginChange, loginChangeId, loginConfirm, loginOpen } from "./logins.schema";
import { changeLogin, confirmLogin, loginAgents, loginStatus, onePasswordAction, openLoginsPage, readLogins } from "./logins.server";
import { z } from "zod";

/** Website logins (docs/plans/website-credentials.md). Permissions are checked in `logins.server.ts`. */
export const loginsRouter = {
  list: authedProcedure.handler(({ context: { session } }) => readLogins(session)),
  agents: authedProcedure.handler(({ context: { session } }) => loginAgents(session)),
  open: authedProcedure
    .input(loginOpen)
    .handler(({ context: { session, user }, input }) => openLoginsPage({ ...session, email: user.email ?? null }, input.loginId)),
  change: authedProcedure.input(loginChange).handler(({ context: { session }, input }) => changeLogin(session, input)),
  status: authedProcedure.input(loginChangeId).handler(({ context: { session }, input }) => loginStatus(session, input.changeId)),
  confirm: authedProcedure.input(loginConfirm).handler(({ context: { session }, input }) => confirmLogin(session, input.changeId, input.code)),
  cancel: authedProcedure.input(loginChangeId).handler(({ context: { session }, input }) => confirmLogin(session, input.changeId)),
  onePassword: authedProcedure
    .input(z.object({ action: z.enum(["sync", "disconnect"]) }))
    .handler(({ context: { session }, input }) => onePasswordAction(session, input.action)),
};
