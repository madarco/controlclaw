import "server-only";
import { billing } from "@/lib/billing/server";
import { db, cuid } from "@/lib/db";
import { invitation, member, organization, team, teamMember, user, verification } from "@/lib/db/schema/auth";
import { orgBilling } from "@/lib/db/schema/payments";
import { and, count, eq, ne, sql } from "drizzle-orm";
import { type MemberRole, toMemberRole } from "@/lib/permissions";
import { emit } from "@/lib/events";
import { invitationKeyMatches } from "@/lib/invitation-key.server";
import { madeForInvitationMarker, sessionBeganMadeForInvitation } from "@/lib/auth.made-for-invitation";
import { removeWaysIn } from "@/lib/auth.unconfirmed-account";
import { NEEDS_KEY_REASON, OPEN_THE_LINK_AS_IT_CAME_MESSAGE } from "./invite-words";

export type InvitationWithDetails = {
  id: string;
  email: string;
  role: string | null;
  teamId: string | null;
  status: string;
  expiresAt: Date;
  organizationId: string;
  organizationName: string;
  teamName: string | null;
  inviterEmail: string;
};

export type InvitationError = {
  type: "not_found" | "expired" | "already_accepted" | "cancelled" | "invalid";
  message: string;
};

/**
 * Fetch and validate an invitation by ID.
 * Returns the invitation with organization/team details or an error.
 */
export async function getInvitationWithDetails(
  invitationId: string
): Promise<{ invitation: InvitationWithDetails } | { error: InvitationError }> {
  try {
    const invitationData = await db.query.invitation.findFirst({
      where: eq(invitation.id, invitationId),
    });

    if (!invitationData) {
      return {
        error: {
          type: "not_found",
          message: "This invitation link doesn’t work. Ask an admin of the organization to send a new one.",
        },
      };
    }

    // Check status
    if (invitationData.status === "accepted") {
      return {
        error: {
          type: "already_accepted",
          message: "You already accepted this invitation. Sign in to open the console.",
        },
      };
    }

    if (invitationData.status === "cancelled") {
      return {
        error: {
          type: "cancelled",
          message: "An owner or admin cancelled this invitation. Ask one of them for a new one.",
        },
      };
    }

    // Check expiry
    if (new Date() > invitationData.expiresAt) {
      return {
        error: {
          type: "expired",
          message: "This invitation has expired. Ask an admin of the organization for a new one.",
        },
      };
    }

    // Fetch organization, team, and inviter details
    const [org, inviterUser, teamData] = await Promise.all([
      db.query.organization.findFirst({
        where: eq(organization.id, invitationData.organizationId),
      }),
      db.query.user.findFirst({
        where: eq(user.id, invitationData.inviterId),
      }),
      invitationData.teamId
        ? db.query.team.findFirst({
            where: eq(team.id, invitationData.teamId),
          })
        : Promise.resolve(null),
    ]);

    if (!org) {
      return {
        error: {
          type: "invalid",
          message: "The organization for this invitation no longer exists.",
        },
      };
    }

    return {
      invitation: {
        id: invitationData.id,
        email: invitationData.email,
        role: invitationData.role,
        teamId: invitationData.teamId,
        status: invitationData.status,
        expiresAt: invitationData.expiresAt,
        organizationId: invitationData.organizationId,
        organizationName: org.name,
        teamName: teamData?.name ?? null,
        inviterEmail: inviterUser?.email ?? "Unknown",
      },
    };
  } catch (error) {
    console.error("Error fetching invitation:", error);
    throw new Error("Failed to fetch invitation", { cause: error });
  }
}

export class InvitationAcceptError extends Error {
  constructor(
    message: string,
    /** `needs_key`: the link's key is missing or wrong, so the page asks for the link as it came. */
    readonly reason: typeof NEEDS_KEY_REASON | null = null,
  ) {
    super(message);
  }
}

/** How the caller shows that it may accept. */
export type AcceptProof =
  /** The key from the invitation link, and the session it is accepted in. */
  | { key: string | null | undefined; sessionId: string }
  /**
   * A self-hosted console's account made for this invitation, as it is made: by a password sign-up
   * with the key, an email link, or a provider that confirmed the address (lib/self-hosted).
   */
  | { madeForThisInvitation: true };

export type AcceptResult = {
  organizationId: string;
  role: MemberRole;
  alreadyMember: boolean;
  /** The account's other sign-ins were removed (see below); the page says so once. */
  signInsRemoved: boolean;
  /** Names of the untouched sign-up organizations deleted with them; the page says so too. */
  organizationsDeleted: string[];
};

/**
 * Join the invitation's organization as an already signed-in user (docs/features/organizations.md,
 * "Accepting").
 *
 * Three things are needed: a session, an account whose address is the invited one (read from the
 * database), and the key from the invitation link (`lib/invitation-key.server.ts`). The key is only
 * in the email (or a self-hosted console's log), so it proves the inbox: a member who knows the
 * invitation's id, or signed up with a colleague's address, cannot accept without it. Accepting
 * never creates a user and never signs anybody in.
 *
 * Accepting with the key confirms the address.
 *
 * When this session began, less than an hour ago, with an email-link sign-in to an account made for
 * an invitation (`lib/auth.made-for-invitation.ts`: created after one to its address, never
 * accepted one, under 30 days old), the account may be a squatter's who signed up with the address
 * to take the invitation. The key's holder holds the inbox, so every other way into the account
 * goes, in the same transaction: the password and linked sign-ins, passkeys, two-factor, API keys,
 * MCP grants and the apps it registered, its other sessions. Only the untouched organization from
 * sign-up is deleted; every other membership stays (see `detachFromOtherOrganizations`). An account
 * accepting in a session it signed in to otherwise (its password, its passkey) loses nothing, and
 * an account that is not made for an invitation is never marked, so it loses nothing either.
 *
 * A user can belong to any number of organizations — joining a second one is the normal case.
 */
export async function acceptInvitation(invitationId: string, currentUser: { id: string }, proof: AcceptProof): Promise<AcceptResult> {
  // Re-validate the invitation: it may have expired or been revoked since the page was rendered.
  const result = await getInvitationWithDetails(invitationId);

  if ("error" in result) {
    throw new InvitationAcceptError(result.error.message);
  }

  const inv = result.invitation;

  const account = await db.query.user.findFirst({ where: eq(user.id, currentUser.id), columns: { email: true, emailVerified: true } });
  if (!account || inv.email.toLowerCase() !== account.email.toLowerCase()) {
    throw new InvitationAcceptError(`This invitation was sent to ${inv.email}.`);
  }

  if ("key" in proof && !invitationKeyMatches(invitationId, inv.email, proof.key)) {
    throw new InvitationAcceptError(OPEN_THE_LINK_AS_IT_CAME_MESSAGE, NEEDS_KEY_REASON);
  }

  const removeOtherSignIns = "sessionId" in proof && (await sessionBeganMadeForInvitation(proof.sessionId));
  const keepSessionId = "sessionId" in proof ? proof.sessionId : null;

  const role = toMemberRole(inv.role);

  // The session's activeTeamId is NOT NULL, so a new member always needs a team in this
  // organization: the invited one, the organization's first, or a fresh default team.
  const teamId = await resolveTeamId(inv.organizationId, inv.teamId);

  // One transaction, and the invitation is claimed by an UPDATE that only matches while it is
  // still pending. Two clicks in flight (a double-click, or the page open in two tabs) then race
  // on that row instead of both inserting a membership.
  const outcome = await db.transaction(async (tx) => {
    const existingMembership = await tx.query.member.findFirst({
      where: and(eq(member.organizationId, inv.organizationId), eq(member.userId, currentUser.id)),
      columns: { id: true },
    });

    const claimed = await tx
      .update(invitation)
      .set({ status: "accepted" })
      .where(and(eq(invitation.id, invitationId), eq(invitation.status, "pending")))
      .returning({ id: invitation.id });

    if (existingMembership) return { alreadyMember: true as const, detached: [] };

    // Somebody else's request claimed the invitation first; it is creating the membership.
    if (claimed.length === 0) return { alreadyMember: true as const, detached: [] };

    // The key proves the inbox: the address is confirmed from now on.
    if (!account.emailVerified) await tx.update(user).set({ emailVerified: true }).where(eq(user.id, currentUser.id));

    let detached: DetachedOrganization[] = [];
    if (removeOtherSignIns && keepSessionId) {
      await removeWaysIn(tx, currentUser.id, keepSessionId);
      detached = await detachFromOtherOrganizations(tx, currentUser.id, inv.organizationId);
      await tx.delete(verification).where(eq(verification.identifier, madeForInvitationMarker(keepSessionId)));
    }

    await tx.insert(member).values({
      id: cuid(),
      organizationId: inv.organizationId,
      userId: currentUser.id,
      role,
      createdAt: new Date(),
    });

    const existingTeamMembership = await tx.query.teamMember.findFirst({
      where: and(eq(teamMember.teamId, teamId), eq(teamMember.userId, currentUser.id)),
      columns: { id: true },
    });
    if (!existingTeamMembership) {
      await tx.insert(teamMember).values({
        id: cuid(),
        teamId,
        userId: currentUser.id,
        createdAt: new Date(),
      });
    }

    return { alreadyMember: false as const, detached };
  });

  if (!outcome.alreadyMember) {
    await emit({
      type: "iam.member.added",
      organizationId: inv.organizationId,
      actorUserId: currentUser.id,
      payload: { role, invitationId, teamId, ...(removeOtherSignIns ? { signInsRemoved: true } : {}) },
    });
    // Team seats past five are billed (`pricing.ts`).
    await billing.syncAgentBilling(inv.organizationId);
    for (const left of outcome.detached) {
      // For us to follow up (an operator event, not on the organization's Activity): an
      // organization this account was in before its owner proved the inbox.
      await emit({
        type: "admin.invited_account_claimed",
        organizationId: left.organizationId,
        actorUserId: currentUser.id,
        payload: { userId: currentUser.id, joinedOrganizationId: inv.organizationId, organizationDeleted: left.deleted, otherMembers: left.membersLeft },
      });
    }
  }

  return {
    organizationId: inv.organizationId,
    role,
    alreadyMember: outcome.alreadyMember,
    signInsRemoved: !outcome.alreadyMember && removeOtherSignIns,
    organizationsDeleted: outcome.detached.filter((d) => d.deleted).map((d) => d.name),
  };
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

type DetachedOrganization = { organizationId: string; name: string; deleted: boolean; membersLeft: number };

/**
 * Whether an organization is the untouched one every sign-up gets: only this account in it, and
 * nothing of its own.
 *
 * Every table that points at an organization deletes with it, so this cannot be left to the
 * database, and a list of "things a person sets up" goes stale with the next table. So every table
 * with a foreign key to `organization` is asked, in one query, except the rows a sign-up itself
 * makes (`SIGN_UP_MAKES`). Any other row keeps the organization. `org_billing` is judged by what it
 * holds: free months or a used trial keep the organization.
 */
const SIGN_UP_MAKES = new Set(["member", "team", "org_update_settings", "signup_journey", "org_billing"]);

/**
 * Tables that always point at `organization`. If the list read from the catalog lacks one, the
 * read went wrong (a role that sees less, a renamed schema): the organization is kept.
 */
const ALWAYS_REFERENCE_ORGANIZATION = ["vm", "invitation"];

let organizationReferences: Promise<{ table: string; column: string }[]> | null = null;

/**
 * Every (table, column) in `public` with a foreign key to `public.organization`, read once per
 * process. From `pg_catalog`, which lists every constraint whatever role reads it;
 * `information_schema` shows only the tables the role owns, and a role with grants but not
 * ownership would read nothing. Both sides are held to `public`: production also has an
 * `organization` table in `neon_auth`, whose tables are not ours.
 */
function referencesToOrganization(tx: Tx): Promise<{ table: string; column: string }[]> {
  organizationReferences ??= tx
    .execute(sql`
      select distinct src.relname as "table", att.attname as "column"
      from pg_catalog.pg_constraint con
      join pg_catalog.pg_class src on src.oid = con.conrelid
      join pg_catalog.pg_namespace srcns on srcns.oid = src.relnamespace
      join pg_catalog.pg_class dst on dst.oid = con.confrelid
      join pg_catalog.pg_namespace dstns on dstns.oid = dst.relnamespace
      join pg_catalog.pg_attribute att on att.attrelid = con.conrelid and att.attnum = any (con.conkey)
      where con.contype = 'f'
        and dst.relname = 'organization' and dstns.nspname = 'public'
        and srcns.nspname = 'public'`)
    .then((result) => rowsOf<{ table: string; column: string }>(result))
    .catch((error) => {
      organizationReferences = null;
      throw error;
    });
  return organizationReferences;
}

/** The rows of a raw query, whichever driver answered (node-postgres or PGlite). */
function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return ((result as { rows?: T[] }).rows ?? []) as T[];
}

export async function untouchedSignUpOrganization(tx: Tx, organizationId: string, members: number): Promise<boolean> {
  if (members !== 1) return false;
  const org = await tx.query.organization.findFirst({ where: eq(organization.id, organizationId), columns: { stripeCustomerId: true } });
  if (!org || org.stripeCustomerId) return false;
  const billing = await tx.query.orgBilling.findFirst({ where: eq(orgBilling.organizationId, organizationId) });
  // Free months, or a trial already used: the organization carries something of value.
  if (billing && (billing.complimentaryUntil || billing.trialUsedAt)) return false;
  // Fails closed: anything unexpected keeps the organization. In a savepoint, so a failed query
  // cannot abort the acceptance's transaction.
  try {
    return await tx.transaction(async (inner) => {
      const all = await referencesToOrganization(inner as unknown as Tx);
      const tables = new Set(all.map((r) => r.table));
      if (!ALWAYS_REFERENCE_ORGANIZATION.every((t) => tables.has(t))) {
        console.error("[invitation] the foreign keys to organization read incomplete; the organization is kept", { organizationId, found: tables.size });
        return false;
      }
      const refs = all.filter((r) => !SIGN_UP_MAKES.has(r.table));
      const anything = sql.join(
        refs.map((r) => sql`select 1 from ${sql.identifier("public")}.${sql.identifier(r.table)} where ${sql.identifier(r.column)} = ${organizationId}`),
        sql` union all `,
      );
      const found = rowsOf<unknown>(await inner.execute(sql`select exists (${anything}) as "found"`));
      return !(found[0] as { found?: boolean } | undefined)?.found;
    });
  } catch (error) {
    console.error("[invitation] could not tell whether the sign-up organization is untouched; it is kept", { organizationId, error });
    return false;
  }
}

/** For tests: read the foreign keys again (another role, another schema). */
export function forgetOrganizationReferences(): void {
  organizationReferences = null;
}

/**
 * The account's other organizations, made or joined before its owner proved the inbox, maybe by
 * somebody else.
 *
 * The untouched one from sign-up (`untouchedSignUpOrganization`) is deleted, and the page says so.
 * Every other membership stays: taking the account out could leave an organization with running
 * agents and no member or no owner, and it may be the person's own organization. Whoever made the
 * account has no way in any more, so keeping it is safe; each such organization gets an event for
 * us to look at. Agents are never stopped here.
 */
async function detachFromOtherOrganizations(tx: Tx, userId: string, joiningOrganizationId: string): Promise<DetachedOrganization[]> {
  const memberships = await tx
    .select({ organizationId: member.organizationId, name: organization.name })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(and(eq(member.userId, userId), ne(member.organizationId, joiningOrganizationId)));
  const detached: DetachedOrganization[] = [];
  for (const { organizationId, name } of memberships) {
    const [members] = await tx.select({ n: count() }).from(member).where(eq(member.organizationId, organizationId));
    const membersLeft = members.n - 1;
    if (await untouchedSignUpOrganization(tx, organizationId, members.n)) {
      await tx.delete(organization).where(eq(organization.id, organizationId));
      detached.push({ organizationId, name, deleted: true, membersLeft });
      continue;
    }
    detached.push({ organizationId, name, deleted: false, membersLeft });
  }
  return detached;
}

async function resolveTeamId(organizationId: string, invitedTeamId: string | null): Promise<string> {
  if (invitedTeamId) {
    const invited = await db.query.team.findFirst({
      where: and(eq(team.id, invitedTeamId), eq(team.organizationId, organizationId)),
      columns: { id: true },
    });
    if (invited) return invited.id;
  }

  const first = await db.query.team.findFirst({
    where: eq(team.organizationId, organizationId),
    columns: { id: true },
  });
  if (first) return first.id;

  const id = cuid();
  await db.insert(team).values({ id, name: "Default Team", organizationId, createdAt: new Date(), updatedAt: new Date() });
  return id;
}
