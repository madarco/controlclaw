import "server-only";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { and, eq, gt, min, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { invitation, user, verification } from "@/lib/db/schema/auth";
import { event } from "@/lib/db/schema/events";

/**
 * An account "made for an invitation" (docs/features/organizations.md, "Accepting").
 *
 * The threat: a member signs up with a colleague's address (a password, and maybe a passkey or
 * two-factor) after the colleague was invited, to take the invitation. The member cannot accept,
 * since the key is only in the colleague's email. But the colleague must still be able to get in
 * and accept, and the member's ways in must go when they do.
 *
 * An account is made for an invitation while all three hold:
 * - it was created after the earliest invitation ever sent to its address (whoever squats a
 *   colleague's invitation must learn of it first, and nobody can make an old account young);
 * - it has never accepted an invitation (once its owner has, with the key, it is settled for good);
 * - it is less than 30 days old (bounds an invitation planted before the owner ever signed up).
 *
 * For such an account only:
 * - an email-link sign-in is not asked for the second factor (`lib/auth.two-factor.ts`): the
 *   two-factor may be the squatter's, and the inbox is the person the invitation was for;
 * - that session is marked for an hour. If its holder accepts an invitation with the key in that
 *   hour, the account's other ways in are removed (`acceptInvitation`). Nothing is removed here.
 *
 * Every other account is challenged and kept exactly as before.
 */

/** How long after an account is made it can still count as made for an invitation. */
export const MADE_FOR_INVITATION_DAYS = 30;

/** How long after the email link an acceptance in that session still removes the other sign-ins. */
export const MARKER_LIFETIME_MS = 60 * 60 * 1000;

const MARKER_PREFIX = "cc-email-link-made-for-invitation:";

/** Whether this account is, right now, made for an invitation (see above). */
export async function madeForAnInvitation(userId: string): Promise<boolean> {
  const account = await db.query.user.findFirst({ where: eq(user.id, userId), columns: { email: true, createdAt: true } });
  if (!account) return false;
  if (Date.now() - account.createdAt.getTime() > MADE_FOR_INVITATION_DAYS * 24 * 60 * 60 * 1000) return false;
  const address = account.email.toLowerCase();
  const [earliest] = await db
    .select({ at: min(invitation.createdAt) })
    .from(invitation)
    .where(sql`lower(${invitation.email}) = ${address}`);
  if (!earliest?.at || !(account.createdAt > earliest.at)) return false;
  // Ever accepted: an accepted invitation to its address, or the event an acceptance records
  // (kept when the organization that invited it is deleted with its invitations).
  const accepted = await db.query.invitation.findFirst({
    where: and(sql`lower(${invitation.email}) = ${address}`, eq(invitation.status, "accepted")),
    columns: { id: true },
  });
  if (accepted) return false;
  const joined = await db
    .select({ id: event.id })
    .from(event)
    .where(and(eq(event.type, "iam.member.added"), eq(event.actorUserId, userId), sql`${event.payload} ? 'invitationId'`))
    .limit(1);
  return joined.length === 0;
}

/** Tokens of email links signing in to an account made for an invitation, while the request runs. */
const madeForInvitationAtLink = new Map<string, string>();

/** This email-link sign-in (by its token) is to an account made for an invitation. */
export function emailLinkToAccountMadeForInvitation(token: unknown): boolean {
  return typeof token === "string" && madeForInvitationAtLink.has(token);
}

/** The session began, less than an hour ago, with an email-link sign-in to such an account. */
export async function sessionBeganMadeForInvitation(sessionId: string): Promise<boolean> {
  const row = await db.query.verification.findFirst({
    where: and(eq(verification.identifier, `${MARKER_PREFIX}${sessionId}`), gt(verification.expiresAt, new Date())),
    columns: { id: true },
  });
  return !!row;
}

/** The marker's identifier, for removing it once it was used. */
export function madeForInvitationMarker(sessionId: string): string {
  return `${MARKER_PREFIX}${sessionId}`;
}

export function madeForInvitationEmailLink(): BetterAuthPlugin {
  return {
    id: "made-for-invitation-email-link",
    hooks: {
      before: [
        {
          matcher: (context) => context.path === "/magic-link/verify",
          handler: createAuthMiddleware(async (ctx) => {
            const token = typeof ctx.query?.token === "string" ? ctx.query.token : null;
            if (!token) return;
            // The magic-link plugin stores its token as it is (`storeToken: "plain"`, the default).
            const stored = await ctx.context.internalAdapter.findVerificationValue(`magic-link:${token}`);
            if (!stored || stored.expiresAt < new Date()) return;
            let email: unknown;
            try {
              email = (JSON.parse(stored.value) as { email?: unknown }).email;
            } catch {
              return;
            }
            if (typeof email !== "string") return;
            const row = await db.query.user.findFirst({ where: eq(user.email, email.toLowerCase()), columns: { id: true } });
            if (!row || !(await madeForAnInvitation(row.id))) return;
            madeForInvitationAtLink.set(token, row.id);
            // The after hooks of this same request read it; nothing else should.
            setTimeout(() => madeForInvitationAtLink.delete(token), 60_000).unref?.();
          }),
        },
      ],
      after: [
        {
          matcher: (context) => context.path === "/magic-link/verify",
          handler: createAuthMiddleware(async (ctx) => {
            const token = typeof ctx.query?.token === "string" ? ctx.query.token : null;
            const userId = token ? madeForInvitationAtLink.get(token) : undefined;
            const created = ctx.context.newSession;
            if (!userId || !created || created.user.id !== userId) return;
            const expiresAt = new Date(Math.min(created.session.expiresAt.getTime(), Date.now() + MARKER_LIFETIME_MS));
            await db.insert(verification).values({ id: cuid(), identifier: madeForInvitationMarker(created.session.id), value: userId, expiresAt });
          }),
        },
      ],
    },
  };
}
