import type { Metadata } from "next";
import { requirePagePermission } from "@/lib/page-guard";
import { SecuritySettings } from "@/app/(iam)/components/SecuritySettings";
import { getSecurityOverview } from "@/app/(iam)/lib/two-factor.server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { user } from "@/lib/db/schema/auth";

export const metadata: Metadata = {
  title: "Security",
  description: "Your password, two-step sign-in, backup codes and passkeys",
};

/**
 * Every role may open it: the second factor is a property of the person, not of what they are
 * allowed to do here, and a member has exactly as much reason to protect their account as an owner.
 * `viewConsole` is held by every role, so the guard only turns away a session with no membership.
 *
 * This is also the page the organization-wide requirement sends people to, so it must stay
 * reachable by someone who is otherwise blocked — see `ConsoleLayout`.
 */
export default async function SecuritySettingsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requirePagePermission("viewConsole", "/settings/profile");
  // `?setup=required` is how the organization-wide gate says why somebody landed here rather than
  // where they were going. See `(iam)/lib/two-factor-gate.ts`.
  const setupRequired = (await searchParams).setup === "required";
  const overview = await getSecurityOverview({
    userId: session.userId,
    organizationId: session.organizationId,
    role: session.memberRole,
  });

  const me = await db.query.user.findFirst({ where: eq(user.id, session.userId), columns: { email: true, emailVerified: true } });
  return <SecuritySettings overview={overview} setupRequired={setupRequired} unconfirmedEmail={me && !me.emailVerified ? me.email : null} />;
}
