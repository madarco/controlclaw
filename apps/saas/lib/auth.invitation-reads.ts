import "server-only";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { member } from "@/lib/db/schema/auth";
import { hasPermission, toMemberRole } from "@/lib/permissions";

/**
 * better-auth's organization endpoints that show an organization's invitations (who was invited,
 * with which role, and the invitation's id) answer any member. The console's own list
 * (`members.listInvitations`) is for owners and admins only, so these follow the same rule:
 *
 * - `/organization/list-invitations` refuses a plain member. The organization is worked out
 *   exactly as that endpoint does: `organizationId`, else the session's active one. It ignores
 *   `organizationSlug`, so this does too; a check by slug could be pointed at another organization.
 * - `/organization/get-full-organization` still answers (the members and teams are theirs to see),
 *   with the invitations taken out. The check is on the organization the answer is for.
 */

export const INVITATIONS_NOT_YOURS_MESSAGE = "Only owners and admins can see this organization's invitations.";

/**
 * better-auth's own ways to accept, reject or read one invitation. They know nothing of the link's
 * key, so they are refused for everyone: the console's `members.accept`, which needs the key, is
 * the one way to accept (`acceptInvitation`).
 */
export const INVITATION_ID_PATHS = ["/organization/accept-invitation", "/organization/reject-invitation", "/organization/get-invitation"] as const;

export const OPEN_THE_LINK_MESSAGE = "Open the invitation link from your email to accept it.";

async function mayReadInvitations(userId: string, organizationId: string): Promise<boolean> {
  const row = await db.query.member.findFirst({
    where: and(eq(member.organizationId, organizationId), eq(member.userId, userId)),
    columns: { role: true },
  });
  return !!row && hasPermission(toMemberRole(row.role), "viewTeamMembers");
}

export function invitationReadGuard(): BetterAuthPlugin {
  return {
    id: "invitation-read-guard",
    hooks: {
      before: [
        {
          matcher: (context) => (INVITATION_ID_PATHS as readonly string[]).includes(context.path ?? ""),
          handler: createAuthMiddleware(async () => {
            throw new APIError("FORBIDDEN", { message: OPEN_THE_LINK_MESSAGE });
          }),
        },
        {
          matcher: (context) => context.path === "/organization/list-invitations",
          handler: createAuthMiddleware(async (ctx) => {
            // A server call with no session is ours; the endpoint itself refuses a missing session.
            const current = await getSessionFromCtx(ctx);
            if (!current) return;
            const query = ctx.query as { organizationId?: unknown } | undefined;
            const active = (current.session as { activeOrganizationId?: string | null }).activeOrganizationId ?? null;
            const organizationId = (typeof query?.organizationId === "string" && query.organizationId) || active;
            // Nothing named: the endpoint refuses on its own.
            if (!organizationId) return;
            const isMember = await db.query.member.findFirst({
              where: and(eq(member.organizationId, organizationId), eq(member.userId, current.user.id)),
              columns: { id: true },
            });
            // Not a member: the endpoint refuses with its own message.
            if (!isMember) return;
            if (!(await mayReadInvitations(current.user.id, organizationId))) {
              throw new APIError("FORBIDDEN", { message: INVITATIONS_NOT_YOURS_MESSAGE });
            }
          }),
        },
      ],
      after: [
        {
          matcher: (context) => context.path === "/organization/get-full-organization",
          handler: createAuthMiddleware(async (ctx) => {
            const answer = ctx.context.returned as { id?: unknown; invitations?: unknown } | null | undefined;
            if (!answer || typeof answer !== "object" || !("invitations" in answer) || typeof answer.id !== "string") return;
            const current = await getSessionFromCtx(ctx);
            if (current && (await mayReadInvitations(current.user.id, answer.id))) return;
            return ctx.json({ ...answer, invitations: [] });
          }),
        },
      ],
    },
  };
}
