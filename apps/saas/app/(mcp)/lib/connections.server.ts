import "server-only";
import { and, desc, eq } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { db } from "@/lib/db";
import { organization, user } from "@/lib/db/schema/auth";
import { oauthAccessToken, oauthClient, oauthConsent, oauthRefreshToken } from "@/lib/db/schema/oauth";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { mcpResource } from "@/lib/mcp/config";
import type { ConnectedAppsView, McpConnection } from "./connections.schema";
import { verifiedHostOf } from "./oauth-flow";

const MAX_ROWS = 200;

function select() {
  return db
    .select({
      id: oauthConsent.id,
      clientId: oauthConsent.clientId,
      clientName: oauthClient.name,
      organizationId: organization.id,
      organizationName: organization.name,
      userId: user.id,
      userName: user.name,
      userEmail: user.email,
      scopes: oauthConsent.scopes,
      connectedAt: oauthConsent.createdAt,
      lastUsedAt: oauthConsent.lastUsedAt,
    })
    .from(oauthConsent)
    .innerJoin(oauthClient, eq(oauthClient.clientId, oauthConsent.clientId))
    .innerJoin(organization, eq(organization.id, oauthConsent.referenceId))
    .innerJoin(user, eq(user.id, oauthConsent.userId));
}

type Row = Awaited<ReturnType<ReturnType<typeof select>["limit"]>>[number];

function toConnection(row: Row): McpConnection {
  return {
    id: row.id,
    clientName: row.clientName,
    verifiedHost: verifiedHostOf(row.clientId),
    organizationId: row.organizationId,
    organizationName: row.organizationName,
    userId: row.userId,
    userName: row.userName,
    userEmail: row.userEmail,
    scopes: (row.scopes ?? []).filter((scope) => scope.startsWith("cc:")),
    connectedAt: row.connectedAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  };
}

/** The person's own connections, in every organization they connected. */
export async function runListMyConnections(userId: string): Promise<McpConnection[]> {
  const rows = await select().where(eq(oauthConsent.userId, userId)).orderBy(desc(oauthConsent.createdAt)).limit(MAX_ROWS);
  return rows.map(toConnection);
}

/** Everyone's connections to one organization. Owners and admins. */
export async function runListOrgConnections(organizationId: string, role: MemberRole): Promise<McpConnection[]> {
  if (!hasPermission(role, "manageMcpConnections")) throw new ORPCError("FORBIDDEN");
  const rows = await select()
    .where(eq(oauthConsent.referenceId, organizationId))
    .orderBy(desc(oauthConsent.createdAt))
    .limit(MAX_ROWS);
  return rows.map(toConnection);
}

/**
 * Disconnects a client: the consent goes, and with it every refresh token for that person, client
 * and organization. Access tokens are JWTs and cannot be recalled, but the MCP route checks the
 * consent on every call, so the next call is refused. Anyone may disconnect their own; owners and
 * admins may disconnect anyone's connection to their organization. With `organizationOnly` (an app's
 * call), only a connection to the actor's active organization, their own included.
 */
export async function runDisconnect(
  consentId: string,
  actor: { userId: string; organizationId: string; memberRole: MemberRole },
  options: { organizationOnly?: boolean } = {},
): Promise<{ ok: true }> {
  const [consent] = await db
    .select({ id: oauthConsent.id, userId: oauthConsent.userId, clientId: oauthConsent.clientId, organizationId: oauthConsent.referenceId, clientName: oauthClient.name })
    .from(oauthConsent)
    .innerJoin(oauthClient, eq(oauthClient.clientId, oauthConsent.clientId))
    .where(eq(oauthConsent.id, consentId))
    .limit(1);
  const own = consent?.userId === actor.userId;
  const asManager =
    consent?.organizationId === actor.organizationId && hasPermission(actor.memberRole, "manageMcpConnections");
  if (!consent || !consent.userId || !consent.organizationId || (!own && !asManager)) throw new ORPCError("NOT_FOUND");
  if (options.organizationOnly && consent.organizationId !== actor.organizationId) throw new ORPCError("NOT_FOUND");

  await db.transaction(async (tx) => {
    const owner = and(
      eq(oauthRefreshToken.userId, consent.userId!),
      eq(oauthRefreshToken.clientId, consent.clientId),
      eq(oauthRefreshToken.referenceId, consent.organizationId!),
    );
    const refreshIds = await tx.select({ id: oauthRefreshToken.id }).from(oauthRefreshToken).where(owner);
    for (const { id } of refreshIds) await tx.delete(oauthAccessToken).where(eq(oauthAccessToken.refreshId, id));
    await tx.delete(oauthRefreshToken).where(owner);
    await tx.delete(oauthConsent).where(eq(oauthConsent.id, consent.id));
  });
  await emit({
    type: "mcp.disconnected",
    organizationId: consent.organizationId,
    actorUserId: actor.userId,
    payload: { client: consent.clientName, userId: consent.userId, byOwner: !own },
  });
  return { ok: true };
}

/**
 * The organization's "codes only in the console" switch (D4). Owners and admins. Turning it on only
 * removes a way to confirm, so neither direction needs a code.
 */
export async function runSetCodesInConsole(
  enabled: boolean,
  actor: { userId: string; organizationId: string; memberRole: MemberRole },
): Promise<{ codesInConsole: boolean }> {
  if (!hasPermission(actor.memberRole, "manageMcpConnections")) throw new ORPCError("FORBIDDEN");
  await db.update(organization).set({ mcpCodesInConsole: enabled }).where(eq(organization.id, actor.organizationId));
  await emit({
    type: "mcp.codes_in_console",
    organizationId: actor.organizationId,
    actorUserId: actor.userId,
    payload: { enabled },
  });
  return { codesInConsole: enabled };
}

/**
 * The Apps section of the Devices page. Every role gets its own connections, in every
 * organization. Owners and admins (`manageMcpConnections`) also get everyone's connections to the
 * active organization and the codes switch. The procedures that change anything check the role
 * again.
 */
export async function runGetConnectedAppsView(session: {
  userId: string;
  organizationId: string;
  memberRole: MemberRole;
}): Promise<ConnectedAppsView> {
  const canSeeOrganization = hasPermission(session.memberRole, "manageMcpConnections");
  const [mine, others, [org]] = await Promise.all([
    runListMyConnections(session.userId),
    canSeeOrganization ? runListOrgConnections(session.organizationId, session.memberRole) : Promise.resolve(null),
    db
      .select({ name: organization.name, codesInConsole: organization.mcpCodesInConsole })
      .from(organization)
      .where(eq(organization.id, session.organizationId))
      .limit(1),
  ]);
  return {
    serverUrl: mcpResource(),
    mine,
    organization: others,
    organizationName: org?.name ?? "this organization",
    userId: session.userId,
    codesInConsole: canSeeOrganization ? (org?.codesInConsole ?? false) : null,
  };
}
