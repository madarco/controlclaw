import { isSelfHosted } from "@/lib/runtime-env";
import { ONE_ORGANIZATION_MESSAGE } from "@/lib/self-hosted/words";
import { authedProcedure } from "@/lib/orpc";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { member, organization, team, teamMember } from "@/lib/db/schema/auth";
import { subscription } from "@/lib/db/schema/payments";
import { and, eq, inArray, ne } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { toMemberRole } from "@/lib/permissions";
import { resolvePlanSlug } from "@/app/(agents)/lib/agent-quota";
import { billingFlags } from "@/lib/billing/flags";
import { emit } from "@/lib/events";
import {
  createOrganizationSchema,
  organizationSummarySchema,
  renameOrganizationSchema,
  setActiveOrganizationSchema,
} from "./organizations.schema";
import { OrganizationRenameError, renameOrganization } from "./organization-settings.server";
import { z } from "zod";

/**
 * The organizations a user belongs to, the one that is active, and how to move between them.
 *
 * Switching is two Better Auth calls, not one: `setActiveOrganization` moves
 * `session.activeOrganizationId` but leaves `activeTeamId` pointing at the previous organization's
 * team, and `session.activeTeamId` is NOT NULL and feeds every team-scoped read. Both endpoints
 * rewrite the session cookie, which a direct UPDATE on the session row would not — the cookie
 * cache would keep serving the old organization for up to five minutes.
 */

/** Every organization the caller is a member of, with their role and the org's plan. */
const list = authedProcedure.output(z.array(organizationSummarySchema)).handler(async ({ context }) => {
  const memberships = await db
    .select({
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      role: member.role,
    })
    .from(member)
    .innerJoin(organization, eq(member.organizationId, organization.id))
    .where(eq(member.userId, context.session.userId))
    .orderBy(organization.name);

  if (memberships.length === 0) return [];

  // One query for the plans instead of one per organization. A canceled row is no plan, as in the
  // console chrome and the agent quota.
  const subs = await db
    .select({ referenceId: subscription.referenceId, plan: subscription.plan })
    .from(subscription)
    .where(
      and(
        inArray(
          subscription.referenceId,
          memberships.map((m) => m.id),
        ),
        ne(subscription.status, "canceled"),
      ),
    );
  const planByOrg = new Map(subs.map((s) => [s.referenceId, resolvePlanSlug(s.plan)]));
  // A build with no billing has one plan and no subscription rows (docs/plans/oss-fleet-seam.md).
  const planOf = (orgId: string) => (billingFlags.enabled ? (planByOrg.get(orgId) ?? null) : ("unlimited" as const));

  return memberships.map((m) => ({
    id: m.id,
    name: m.name,
    slug: m.slug,
    role: toMemberRole(m.role),
    plan: planOf(m.id),
    active: m.id === context.session.organizationId,
  }));
});

/** Make one of the caller's organizations the active one for this session. */
const setActive = authedProcedure
  .input(setActiveOrganizationSchema)
  .output(organizationSummarySchema)
  .handler(async ({ input, context }) => {
    const membership = await db.query.member.findFirst({
      where: and(eq(member.userId, context.session.userId), eq(member.organizationId, input.organizationId)),
      columns: { role: true },
      with: { organization: { columns: { id: true, name: true, slug: true } } },
    });

    if (!membership?.organization) {
      throw new ORPCError("FORBIDDEN", { message: "You aren’t a member of this organization" });
    }

    await switchSession(context.headers, input.organizationId, context.session.userId);

    const sub = await db.query.subscription.findFirst({
      where: and(eq(subscription.referenceId, input.organizationId), ne(subscription.status, "canceled")),
      columns: { plan: true },
    });

    return {
      id: membership.organization.id,
      name: membership.organization.name,
      slug: membership.organization.slug,
      role: toMemberRole(membership.role),
      plan: billingFlags.enabled ? resolvePlanSlug(sub?.plan) : ("unlimited" as const),
      active: true,
    };
  });

/**
 * Create an organization and switch to it. Better Auth's endpoint creates the default team and the
 * caller's owner membership; no onboarding draft is written, so the console renders the empty
 * organization instead of pushing the owner back into the signup wizard.
 */
const create = authedProcedure
  .input(createOrganizationSchema)
  .output(organizationSummarySchema)
  .handler(async ({ input, context }) => {
    // A self-hosted console has one organization (docs/features/self-hosted.md).
    if (isSelfHosted()) throw new ORPCError("FORBIDDEN", { message: ONE_ORGANIZATION_MESSAGE });
    const slug = await uniqueSlug(input.name);

    let created: { id: string; name: string; slug: string } | null = null;
    try {
      created = (await auth.api.createOrganization({
        headers: context.headers,
        body: { name: input.name, slug, userId: context.session.userId, keepCurrentActiveOrganization: true },
      })) as { id: string; name: string; slug: string } | null;
    } catch (error) {
      throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "Couldn’t create the organization", cause: error });
    }

    if (!created) {
      throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "Couldn’t create the organization" });
    }

    await switchSession(context.headers, created.id, context.session.userId);

    await emit({
      type: "iam.organization.created",
      organizationId: created.id,
      actorUserId: context.session.userId,
      payload: { name: created.name, slug: created.slug },
    });

    // No plan until someone picks one on the plan page (docs/features/billing.md).
    return { id: created.id, name: created.name, slug: created.slug, role: "owner", plan: null, active: true };
  });

/**
 * Rename the ACTIVE organization (Settings → Organization). Owners and admins only; the slug is
 * left alone. The console chrome is server-rendered, so the page calls `router.refresh()` after
 * this and the switcher picks up the new name without a reload.
 */
const rename = authedProcedure
  .input(renameOrganizationSchema)
  .output(z.object({ name: z.string(), changed: z.boolean() }))
  .handler(async ({ input, context }) => {
    try {
      return await renameOrganization({
        organizationId: context.session.organizationId,
        actorUserId: context.session.userId,
        role: context.session.memberRole,
        name: input.name,
      });
    } catch (error) {
      if (error instanceof OrganizationRenameError) {
        const code = error.code === "forbidden" ? "FORBIDDEN" : error.code === "not_found" ? "NOT_FOUND" : "BAD_REQUEST";
        throw new ORPCError(code, { message: error.message });
      }
      throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "Couldn’t rename the organization", cause: error });
    }
  });

/**
 * Point the session at `organizationId` and at a team the user belongs to inside it. Exported for
 * the invitation flow, which switches to the organization the user has just joined.
 */
export async function switchSession(headers: Headers, organizationId: string, userId: string): Promise<void> {
  // Resolve the team FIRST. Setting the organization is already persisted by the time the second
  // call runs, so a failure after it would leave the session pointing at the new organization with
  // the previous one's `activeTeamId` — the cross-organization mix this function exists to prevent.
  const teamRow = await db
    .select({ id: team.id })
    .from(teamMember)
    .innerJoin(team, eq(teamMember.teamId, team.id))
    .where(and(eq(teamMember.userId, userId), eq(team.organizationId, organizationId)))
    .limit(1);

  if (teamRow.length === 0) {
    // Every path that creates a membership also creates a team membership, so this only happens
    // for hand-made rows. Nothing has changed yet: refuse the switch.
    throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "No team available in this organization" });
  }

  // The two calls are independent requests as far as Better Auth is concerned: each resolves the
  // session from the cookies it is handed, and neither mutates `headers`. The cookie the caller
  // sent still describes the previous organization, and since 1.7 `set-active-team` looks the team
  // up scoped to the session's active organization — so handing the second call the original
  // cookies makes it search the organization we are leaving and answer TEAM_NOT_FOUND. Feed it the
  // cookies the first call just issued instead.
  const { headers: issued } = await auth.api.setActiveOrganization({
    headers,
    body: { organizationId },
    returnHeaders: true,
  });

  await auth.api.setActiveTeam({
    headers: withIssuedCookies(headers, issued),
    body: { teamId: teamRow[0].id },
  });
}

/** `sent` with every cookie from `issued` overwriting its own, so a follow-up call reads the new session. */
function withIssuedCookies(sent: Headers, issued: Headers): Headers {
  const jar = new Map<string, string>();
  const put = (pair: string) => {
    const eq = pair.indexOf("=");
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  };

  for (const pair of (sent.get("cookie") ?? "").split(";")) put(pair);
  // Only the name=value part; the attributes after the first `;` belong to Set-Cookie, not Cookie.
  for (const setCookie of issued.getSetCookie()) put(setCookie.split(";")[0]);

  const next = new Headers(sent);
  next.set(
    "cookie",
    Array.from(jar, ([name, value]) => `${name}=${value}`).join("; "),
  );
  return next;
}

/** Slugs are unique across the table; derive one from the name and add a suffix when taken. */
async function uniqueSlug(name: string): Promise<string> {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "org";

  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = attempt === 0 ? base : `${base}-${Math.random().toString(36).slice(2, 7)}`;
    const clash = await db.query.organization.findFirst({
      where: eq(organization.slug, candidate),
      columns: { id: true },
    });
    if (!clash) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

export const organizationsRouter = { list, setActive, create, rename };
