import { authedProcedure } from "@/lib/orpc";
import { revokeBrowserSchema } from "./browsers.schema";
import { runGetBrowsers, runRevokeBrowser, runSignOutAllBrowsers } from "./browsers.server";

const actorOf = (session: { userId: string; memberRole?: string | null }) => ({ userId: session.userId, memberRole: session.memberRole ?? "" });

const list = authedProcedure.handler(async ({ context }) => runGetBrowsers(context.session.organizationId, actorOf(context.session)));
const revoke = authedProcedure.input(revokeBrowserSchema).handler(async ({ input, context }) => runRevokeBrowser(context.session.organizationId, actorOf(context.session), input.deviceId));
const signOutAll = authedProcedure.handler(async ({ context }) => runSignOutAllBrowsers(context.session.organizationId, actorOf(context.session)));

export const browsersRouter = { list, revoke, signOutAll };
