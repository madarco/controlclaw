import "server-only";
import { and, eq } from "drizzle-orm";
import type { JWTPayload } from "jose";
import { db } from "@/lib/db";
import { member, organization, teamMember, team, user } from "@/lib/db/schema/auth";
import { banActive } from "@/lib/user-ban.server";
import { oauthClient, oauthConsent } from "@/lib/db/schema/oauth";
import { organizationSuspension } from "@/lib/db/schema/admin";
import { isValidRole, type MemberRole } from "@/lib/permissions";
import { ORG_CLAIM } from "./config";
import type { PublicMcpCaller } from "./public-server";

/** `last_used_at` is written at most this often per connection. */
const TOUCH_INTERVAL_MS = 60_000;

export type ResolvedCaller = PublicMcpCaller & { consentId: string; lastUsedAt: Date | null };

/**
 * Turns a verified access token into the caller it acts for, or says why it may not act:
 * `revoked` when the consent behind it is gone (disconnected in the console), `not_member` when the
 * person has left the organization the token names, or that organization is suspended from the admin
 * panel (`lib/org-suspension.server.ts`).
 */
export async function resolvePublicCaller(claims: JWTPayload): Promise<ResolvedCaller | "revoked" | "not_member"> {
  const userId = typeof claims.sub === "string" ? claims.sub : null;
  const organizationId = typeof claims[ORG_CLAIM] === "string" ? (claims[ORG_CLAIM] as string) : null;
  const clientId =
    typeof claims.azp === "string" ? claims.azp : typeof claims.client_id === "string" ? claims.client_id : null;
  if (!userId || !organizationId || !clientId) return "revoked";
  const scopes = typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [];

  const [consentRows, memberRows] = await Promise.all([
    db
      .select({ id: oauthConsent.id, lastUsedAt: oauthConsent.lastUsedAt, clientName: oauthClient.name })
      .from(oauthConsent)
      .innerJoin(oauthClient, eq(oauthClient.clientId, oauthConsent.clientId))
      .where(
        and(
          eq(oauthConsent.clientId, clientId),
          eq(oauthConsent.userId, userId),
          eq(oauthConsent.referenceId, organizationId),
          eq(oauthClient.disabled, false),
        ),
      )
      .limit(1),
    db
      .select({
        role: member.role,
        orgName: organization.name,
        userName: user.name,
        email: user.email,
        banned: user.banned,
        banExpires: user.banExpires,
        codesInConsole: organization.mcpCodesInConsole,
        suspended: organizationSuspension.organizationId,
      })
      .from(member)
      .innerJoin(organization, eq(organization.id, member.organizationId))
      .leftJoin(organizationSuspension, eq(organizationSuspension.organizationId, member.organizationId))
      .innerJoin(user, eq(user.id, member.userId))
      .where(and(eq(member.userId, userId), eq(member.organizationId, organizationId)))
      .limit(1),
  ]);
  const consent = consentRows[0];
  if (!consent) return "revoked";
  const membership = memberRows[0];
  if (!membership || banActive(membership) || membership.suspended || !isValidRole(membership.role)) return "not_member";

  const teams = await db
    .select({ id: teamMember.teamId })
    .from(teamMember)
    .innerJoin(team, eq(team.id, teamMember.teamId))
    .where(and(eq(teamMember.userId, userId), eq(team.organizationId, organizationId)));

  return {
    consentId: consent.id,
    lastUsedAt: consent.lastUsedAt,
    principal: {
      kind: "user",
      userId,
      organizationId,
      memberRole: membership.role as MemberRole,
      teamIds: teams.map((row) => row.id),
      scopes,
      clientId,
    },
    user: { id: userId, name: membership.userName, email: membership.email },
    organization: { id: organizationId, name: membership.orgName },
    client: { id: clientId, name: consent.clientName },
    codesInConsole: membership.codesInConsole,
  };
}

/** Records that a connection was used, at most once a minute. Best effort. */
export async function touchConsent(consentId: string, lastUsedAt: Date | null): Promise<void> {
  if (lastUsedAt && Date.now() - lastUsedAt.getTime() < TOUCH_INTERVAL_MS) return;
  try {
    await db.update(oauthConsent).set({ lastUsedAt: new Date() }).where(eq(oauthConsent.id, consentId));
  } catch (error) {
    console.error("touchConsent failed", error);
  }
}
