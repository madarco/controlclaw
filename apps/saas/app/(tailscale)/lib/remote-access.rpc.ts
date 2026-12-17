import { ORPCError } from "@orpc/server";
import { authedProcedure } from "@/lib/orpc";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { connectRemoteAccessSchema, turnOnAgentSchema } from "./remote-access.schema";
import { connectRemoteAccess, disconnectRemoteAccess, getRemoteAccess, refreshRemoteAccess, turnOnAgentTailnet } from "./remote-access.server";

/** Remote access with Tailscale on a self-hosted console (docs/features/tailscale.md). */
const actorOf = (session: { userId: string; memberRole?: string | null }) => ({ userId: session.userId, memberRole: session.memberRole ?? "" });

/** Owners and admins, as Private cloud: the policy, the firewall's state, and (refresh) a read through the Docker socket. */
function need(role: string | null | undefined) {
  if (!hasPermission((role ?? "") as MemberRole, "manageFirewall")) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can do this." });
}

const get = authedProcedure.handler(async ({ context }) => {
  need(context.session.memberRole);
  return getRemoteAccess(context.session.organizationId);
});
const refresh = authedProcedure.handler(async ({ context }) => {
  need(context.session.memberRole);
  return refreshRemoteAccess(context.session.organizationId);
});
const connect = authedProcedure.input(connectRemoteAccessSchema).handler(async ({ input, context }) => connectRemoteAccess(context.session.organizationId, actorOf(context.session), input));
const disconnect = authedProcedure.handler(async ({ context }) => disconnectRemoteAccess(context.session.organizationId, actorOf(context.session)));
const turnOnAgent = authedProcedure.input(turnOnAgentSchema).handler(async ({ input, context }) => turnOnAgentTailnet(context.session.organizationId, actorOf(context.session), input.vmId));

export const remoteAccessRouter = { get, refresh, connect, disconnect, turnOnAgent };
