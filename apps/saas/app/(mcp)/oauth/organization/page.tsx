import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { member, organization } from "@/lib/db/schema/auth";
import { isValidRole, type MemberRole } from "@/lib/permissions";
import { toSearchParams } from "../../lib/oauth-flow";
import { OrgPickerFlow } from "./OrgPickerFlow";

/** Between sign-in and consent, for people in more than one organization. */
export default async function OAuthOrganizationPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = toSearchParams(await searchParams);
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) redirect(`/login?returnUrl=${encodeURIComponent(`/oauth/organization?${params.toString()}`)}`);

  const rows = await db
    .select({ id: organization.id, name: organization.name, role: member.role })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(eq(member.userId, session.user.id))
    .orderBy(organization.name);
  const organizations = rows
    .filter((row) => isValidRole(row.role))
    .map((row) => ({ id: row.id, name: row.name, role: row.role as MemberRole }));
  return <OrgPickerFlow organizations={organizations} />;
}
