import "server-only";
import { eq } from "drizzle-orm";
import { headers } from "next/headers";
import { db } from "@/lib/db";
import { organization, passkey, user } from "@/lib/db/schema/auth";
import { CONSOLE_PATHNAME_HEADER } from "@/lib/console-pathname";

/**
 * The organization-wide two-factor requirement, enforced.
 *
 * When an owner has turned it on, anyone in that organization without a second factor is sent to
 * set one up and cannot reach the rest of the console until they have. Nobody is signed out and no
 * account is suspended: the sessions people already hold keep working, they just land on one page
 * until they finish.
 */

/**
 * The one path that stays reachable while somebody is being made to set two-factor up: the page
 * that fixes it. Gating that would be a redirect loop and a user with nowhere to go.
 *
 * Billing used to be here too, on the grounds that an unpaid invoice should never be un-payable.
 * It was a half-measure: the same requirement is enforced on every oRPC call (`lib/orpc.ts`), so
 * the billing page loaded but everything on it was refused — an empty page that still could not be
 * paid from. Nobody is stranded by dropping it, either: an owner cannot turn the requirement on
 * without having two-factor themselves, and anyone else is two minutes from having it.
 */
const ALWAYS_REACHABLE = ["/settings/security"];

/** Where a blocked user is sent. The query string is what the page uses to explain itself. */
export const TWO_FACTOR_SETUP_URL = "/settings/security?setup=required";

/**
 * Whether this person still owes their organization a second factor.
 *
 * The rule on its own, with no pathname in it, so the page guard below and the oRPC middleware in
 * `lib/orpc.ts` cannot come to different conclusions about the same session.
 *
 * **A passkey counts.** Everything else in this feature says so — `NEVER_CHALLENGED` in
 * `lib/auth.two-factor.ts` lets a passkey sign-in through without a code, and the Security page
 * tells the reader "a passkey signs you in on its own, it counts as both steps". If the requirement
 * demanded an authenticator app regardless, somebody who had done the *stronger* thing and
 * registered a hardware key would be redirected to set up a phone app on every page, for ever.
 */
export async function twoFactorRequirementUnmet(input: {
  userId: string;
  organizationId: string;
}): Promise<boolean> {
  const org = await db.query.organization.findFirst({
    where: eq(organization.id, input.organizationId),
    columns: { requireTwoFactor: true },
  });
  if (!org?.requireTwoFactor) return false;

  return !(await hasSecondFactor(input.userId));
}

/** An authenticator app, or a passkey. Either one is a second factor. */
export async function hasSecondFactor(userId: string): Promise<boolean> {
  const [me, keys] = await Promise.all([
    db.query.user.findFirst({ where: eq(user.id, userId), columns: { twoFactorEnabled: true } }),
    db.select({ id: passkey.id }).from(passkey).where(eq(passkey.userId, userId)).limit(1),
  ]);
  return Boolean(me?.twoFactorEnabled) || keys.length > 0;
}

/**
 * Where this request should be redirected to, or null to let it through.
 *
 * The pathname comes from the header `proxy.ts` sets, because a Next.js layout is not told which
 * page it is rendering. A request that somehow arrives without it is let through rather than
 * redirected: guessing would risk sending someone in a loop, and every page behind this still
 * checks its own permissions from the session.
 */
export async function twoFactorGateRedirect(input: {
  userId: string;
  organizationId: string;
}): Promise<string | null> {
  const requestHeaders = await headers();
  const pathname = requestHeaders.get(CONSOLE_PATHNAME_HEADER);
  if (!pathname) return null;
  if (ALWAYS_REACHABLE.some((p) => pathname === p || pathname.startsWith(`${p}/`))) return null;

  if (!(await twoFactorRequirementUnmet(input))) return null;
  return TWO_FACTOR_SETUP_URL;
}
