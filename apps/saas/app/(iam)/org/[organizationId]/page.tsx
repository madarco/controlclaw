import { headers } from "next/headers";
import { redirect } from "next/navigation";
import Link from "next/link";
import { and, eq } from "drizzle-orm";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { member, organization } from "@/lib/db/schema/auth";
import { safeRelativePath } from "@/lib/auth.two-factor.shared";
import { OpenInOrgCard } from "../../components/OpenInOrgCard";

interface OrgLinkPageProps {
  params: Promise<{ organizationId: string }>;
  searchParams: Promise<{ to?: string | string[] }>;
}

/**
 * Where an email's links land (`lib/org-link.ts`): `/org/<id>?to=<path>` opens `path` in that
 * organization. Signed in to it already, the reader goes straight there. Signed in to another of
 * their organizations, they are asked first: a GET changes no state here, so the switch is a
 * button (the same `organizations.setActive` call as the sidebar's switcher), not the link itself.
 * Signed out, the proxy sends them to /login and back.
 */
export default async function OrgLinkPage({ params, searchParams }: OrgLinkPageProps) {
  const { organizationId } = await params;
  const raw = (await searchParams).to;
  const to = safeRelativePath(Array.isArray(raw) ? raw[0] : raw, "/dashboard") ?? "/dashboard";

  const requestHeaders = await headers();
  const session = await auth.api.getSession({ headers: requestHeaders });
  if (!session) redirect(`/login?returnUrl=${encodeURIComponent(`/org/${encodeURIComponent(organizationId)}?to=${encodeURIComponent(to)}`)}`);
  const userId = session.user.id;
  const activeId = (session.session as { activeOrganizationId?: string | null }).activeOrganizationId ?? null;

  const [target, active] = await Promise.all([
    db
      .select({ name: organization.name })
      .from(member)
      .innerJoin(organization, eq(organization.id, member.organizationId))
      .where(and(eq(member.userId, userId), eq(member.organizationId, organizationId)))
      .limit(1),
    activeId && activeId !== organizationId
      ? db
          .select({ name: organization.name })
          .from(member)
          .innerJoin(organization, eq(organization.id, member.organizationId))
          .where(and(eq(member.userId, userId), eq(member.organizationId, activeId)))
          .limit(1)
      : Promise.resolve([]),
  ]);

  if (target.length === 0) {
    return (
      <Shell>
        <h1 className="text-lg font-semibold text-foreground">You aren’t in this organization</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          The link is for an organization you are not a member of, or one that was deleted. Ask one of its owners to invite you.
        </p>
        <Link href="/dashboard" className="mt-6 inline-block text-sm font-medium text-foreground underline">
          Open the console
        </Link>
      </Shell>
    );
  }

  if (activeId === organizationId) redirect(to);

  return (
    <Shell>
      <OpenInOrgCard organizationId={organizationId} organizationName={target[0]!.name} activeName={active[0]?.name ?? null} to={to} />
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-4 py-12">
      <div className="w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-sm">{children}</div>
    </main>
  );
}
