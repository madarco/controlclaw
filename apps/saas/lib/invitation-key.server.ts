import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * The key every invitation link carries (docs/features/organizations.md, "Accepting").
 *
 * Accepting an invitation needs it, in the cloud and on a self-hosted console, and a self-hosted
 * console's password sign-up for an invited address needs it too. The invitation's id is not
 * enough: owners and admins read every id, older events still hold some, and with the id alone a
 * member could sign up as a colleague and take their invitation's role.
 *
 * The key is an HMAC of the invitation's id and address with the console's own secret, so nothing
 * is stored and no answer, event or search can show it. It is put only in the link that is emailed
 * or written to the log, after `#`, so it never reaches the server's request logs either. A resent
 * invitation is a new row with a new id, so the old link's key stops working with it.
 */

function secret(): string | null {
  return process.env.BETTER_AUTH_SECRET?.trim() || process.env.AUTH_SECRET?.trim() || null;
}

/** The key for one invitation; null when the console has no secret (better-auth then refuses to start in production). */
export function invitationKey(invitationId: string, email: string): string | null {
  const key = secret();
  if (!key) return null;
  return createHmac("sha256", key).update(`controlclaw-invitation\n${invitationId}\n${email.trim().toLowerCase()}`).digest("base64url");
}

/** The key typed or carried matches this invitation. Constant time. */
export function invitationKeyMatches(invitationId: string, email: string, candidate: string | null | undefined): boolean {
  const expected = invitationKey(invitationId, email);
  if (!expected || !candidate) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(candidate.trim());
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The link an invitee opens: the page, and the key after `#`. */
export function invitationLink(baseUrl: string, invitationId: string, email: string): string {
  const key = invitationKey(invitationId, email);
  return `${baseUrl}/invite/${invitationId}${key ? `#key=${key}` : ""}`;
}
