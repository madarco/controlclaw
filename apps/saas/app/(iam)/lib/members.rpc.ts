import { authedProcedure, publicProcedure } from "@/lib/orpc";
import { billing } from "@/lib/billing/server";
import { db, cuid } from "@/lib/db";
import { invitation, member, team, teamMember, user, verification } from "@/lib/db/schema/auth";
import { and, desc, eq, gt, inArray, lt, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import {
  canManageMember,
  getAssignableRoles,
  hasPermission,
  toMemberRole,
  type MemberRole,
} from "@/lib/permissions";
import { emailGoesToLog, sendEmail } from "@/lib/email";
import { isSelfHosted } from "@/lib/runtime-env";
import { invitationKey, invitationLink } from "@/lib/invitation-key.server";
import { InvitationTemplate } from "@/lib/emails/invitation";
import { emit } from "@/lib/events";
import { acceptInvitation, InvitationAcceptError } from "@/app/(auth)/lib/invite-acceptance";
import { switchSession } from "./organizations.rpc";
import { auth } from "@/lib/auth";
import { SIGNED_OUT_BEFORE_ACCEPT_MESSAGE, SIGNED_OUT_REASON } from "@/app/(auth)/lib/invite-words";
import {
  acceptInvitationSchema,
  invitationIdSchema,
  inviteMemberSchema,
  listInvitationsSchema,
  removeMemberSchema,
  updateMemberRoleSchema,
  type InvitationListItem,
  type OrgMemberListItem,
} from "./members.schema";
import { emailBaseUrl } from "@/lib/org-link";

/**
 * Members and invitations of the ACTIVE organization. Every query is scoped by
 * `context.session.organizationId`, which follows the org switcher.
 */

const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function requirePermission(role: MemberRole, permission: Parameters<typeof hasPermission>[1]) {
  if (!hasPermission(role, permission)) {
    throw new ORPCError("FORBIDDEN", { message: "Your role doesn’t allow this. Ask an owner or admin." });
  }
}

/** Members of the active organization, with their teams. */
const list = authedProcedure.handler(async ({ context }): Promise<OrgMemberListItem[]> => {
  const { organizationId, memberRole, userId } = context.session;
  requirePermission(memberRole, "viewTeamMembers");

  const members = await db
    .select({
      id: member.id,
      userId: member.userId,
      role: member.role,
      createdAt: member.createdAt,
      userName: user.name,
      userEmail: user.email,
      userImage: user.image,
    })
    .from(member)
    .leftJoin(user, eq(member.userId, user.id))
    .where(eq(member.organizationId, organizationId))
    .orderBy(member.createdAt);

  if (members.length === 0) return [];

  // The teams of this organization only — a member may belong to teams of other organizations too.
  const teamRows = await db
    .select({ userId: teamMember.userId, teamId: team.id, teamName: team.name })
    .from(teamMember)
    .innerJoin(team, eq(teamMember.teamId, team.id))
    .where(
      and(
        eq(team.organizationId, organizationId),
        inArray(
          teamMember.userId,
          members.map((m) => m.userId),
        ),
      ),
    );

  const teamsByUser = new Map<string, { id: string; name: string }[]>();
  for (const row of teamRows) {
    const teams = teamsByUser.get(row.userId) ?? [];
    teams.push({ id: row.teamId, name: row.teamName });
    teamsByUser.set(row.userId, teams);
  }

  return members.map((m) => ({
    id: m.id,
    userId: m.userId,
    role: m.role,
    createdAt: m.createdAt.toISOString(),
    isSelf: m.userId === userId,
    canManage: m.userId !== userId && canManageMember(memberRole, toMemberRole(m.role)),
    user: m.userEmail
      ? { id: m.userId, name: m.userName ?? m.userEmail, email: m.userEmail, image: m.userImage ?? null }
      : null,
    teams: teamsByUser.get(m.userId) ?? [],
  }));
});

/** Invitations of the active organization. Defaults to the pending ones. */
const listInvitations = authedProcedure
  .input(listInvitationsSchema)
  .handler(async ({ input, context }): Promise<InvitationListItem[]> => {
    const { organizationId, memberRole } = context.session;
    requirePermission(memberRole, "viewTeamMembers");

    const conditions = [eq(invitation.organizationId, organizationId)];
    if (input.status === "expired") {
      conditions.push(eq(invitation.status, "pending"), lt(invitation.expiresAt, new Date()));
    } else if (input.status !== "all") {
      conditions.push(eq(invitation.status, input.status));
    }

    const rows = await db
      .select({
        id: invitation.id,
        email: invitation.email,
        role: invitation.role,
        status: invitation.status,
        expiresAt: invitation.expiresAt,
        createdAt: invitation.createdAt,
        teamName: team.name,
        inviterName: user.name,
        inviterEmail: user.email,
      })
      .from(invitation)
      .leftJoin(team, eq(invitation.teamId, team.id))
      .leftJoin(user, eq(invitation.inviterId, user.id))
      .where(and(...conditions))
      .orderBy(desc(invitation.createdAt));

    return rows.map((row) => ({
      id: row.id,
      email: row.email,
      role: toMemberRole(row.role),
      // A pending invitation past its expiry is expired, whatever the column says: nothing sweeps
      // the table, and the accept page rejects it too.
      status: row.status === "pending" && row.expiresAt < new Date() ? "expired" : row.status,
      expiresAt: row.expiresAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      teamName: row.teamName ?? null,
      inviterName: row.inviterName ?? null,
      inviterEmail: row.inviterEmail ?? null,
    }));
  });

/** Invite an email address to the active organization and send the invitation email. */
const invite = authedProcedure.input(inviteMemberSchema).handler(async ({ input, context }) => {
  const { organizationId, memberRole, userId } = context.session;
  requirePermission(memberRole, "inviteMembers");

  if (!getAssignableRoles(memberRole).includes(input.role)) {
    throw new ORPCError("FORBIDDEN", { message: "You can’t assign that role" });
  }

  const email = input.email.toLowerCase();

  const alreadyMember = await db
    .select({ id: member.id })
    .from(member)
    .innerJoin(user, eq(member.userId, user.id))
    .where(and(eq(member.organizationId, organizationId), eq(user.email, email)))
    .limit(1);
  if (alreadyMember.length > 0) {
    throw new ORPCError("CONFLICT", { message: "That person is already a member of this organization" });
  }

  const pending = await db.query.invitation.findFirst({
    where: and(
      eq(invitation.organizationId, organizationId),
      eq(invitation.email, email),
      eq(invitation.status, "pending"),
    ),
    columns: { id: true },
  });
  if (pending) {
    throw new ORPCError("CONFLICT", { message: "An invitation is already pending for that address" });
  }

  const teamId = await resolveInviteTeam(organizationId, input.teamIds);
  const invitationId = await createInvitation({ organizationId, email, role: input.role, teamId, inviterId: userId });

  await emit({
    type: "iam.invitation.sent",
    organizationId,
    actorUserId: userId,
    // No invitation id: every member can read events and search their payloads (Activity).
    payload: { email, role: input.role },
  });

  return { id: invitationId, email, role: input.role, delivery: invitationDelivery() };
});

/** Revoke a pending invitation. The link stops working immediately. */
const revokeInvitation = authedProcedure.input(invitationIdSchema).handler(async ({ input, context }) => {
  const { organizationId, memberRole, userId } = context.session;
  requirePermission(memberRole, "inviteMembers");

  const existing = await db.query.invitation.findFirst({
    where: and(eq(invitation.id, input.invitationId), eq(invitation.organizationId, organizationId)),
    columns: { id: true, status: true, email: true },
  });
  if (!existing) throw new ORPCError("NOT_FOUND", { message: "Invitation not found" });
  if (existing.status === "accepted") {
    throw new ORPCError("CONFLICT", { message: "That invitation has already been accepted" });
  }

  await db.update(invitation).set({ status: "cancelled" }).where(eq(invitation.id, existing.id));

  await emit({
    type: "iam.invitation.revoked",
    organizationId,
    actorUserId: userId,
    // No invitation id, as for `iam.invitation.sent`.
    payload: { email: existing.email },
  });

  return { success: true };
});

/**
 * Send the invitation again. The old row is cancelled and a new one issued, so the previous link
 * stops working and the expiry restarts.
 */
const resendInvitation = authedProcedure.input(invitationIdSchema).handler(async ({ input, context }) => {
  const { organizationId, memberRole, userId } = context.session;
  requirePermission(memberRole, "inviteMembers");

  const existing = await db.query.invitation.findFirst({
    where: and(eq(invitation.id, input.invitationId), eq(invitation.organizationId, organizationId)),
  });
  if (!existing) throw new ORPCError("NOT_FOUND", { message: "Invitation not found" });
  if (existing.status === "accepted") {
    throw new ORPCError("CONFLICT", { message: "That invitation has already been accepted" });
  }

  const role = toMemberRole(existing.role);
  if (!getAssignableRoles(memberRole).includes(role)) {
    throw new ORPCError("FORBIDDEN", { message: "You can’t assign that role" });
  }

  // Issue and send the new invitation BEFORE cancelling the old one: a send failure would
  // otherwise kill a link that was still working.
  const invitationId = await createInvitation({
    organizationId,
    email: existing.email,
    role,
    teamId: existing.teamId ?? (await resolveInviteTeam(organizationId, [])),
    inviterId: userId,
  });
  await db.update(invitation).set({ status: "cancelled" }).where(eq(invitation.id, existing.id));

  await emit({
    type: "iam.invitation.sent",
    organizationId,
    actorUserId: userId,
    // No invitation id (see `invite`). The old one is cancelled, so naming it gives nothing away.
    payload: { email: existing.email, role, resentFrom: existing.id },
  });

  return { id: invitationId, delivery: invitationDelivery() };
});

/** Change a member's role. Owners only, and never on somebody at or above your own level. */
const updateRole = authedProcedure.input(updateMemberRoleSchema).handler(async ({ input, context }) => {
  const { organizationId, memberRole, userId } = context.session;
  requirePermission(memberRole, "editMemberRole");

  const target = await db.query.member.findFirst({
    where: and(eq(member.id, input.memberId), eq(member.organizationId, organizationId)),
  });
  if (!target) throw new ORPCError("NOT_FOUND", { message: "Member not found" });

  if (target.userId === userId) {
    throw new ORPCError("FORBIDDEN", { message: "You can’t change your own role" });
  }
  if (!canManageMember(memberRole, toMemberRole(target.role))) {
    throw new ORPCError("FORBIDDEN", { message: "You can’t change that member’s role" });
  }
  if (!getAssignableRoles(memberRole).includes(input.role)) {
    throw new ORPCError("FORBIDDEN", { message: "You can’t assign that role" });
  }
  if (toMemberRole(target.role) === "owner") {
    await assertNotLastOwner(organizationId, target.id);
  }

  await db.update(member).set({ role: input.role }).where(eq(member.id, target.id));

  await emit({
    type: "iam.member.role_changed",
    organizationId,
    actorUserId: userId,
    payload: { memberId: target.id, from: target.role, to: input.role },
  });

  return { success: true };
});

/** Remove a member from the active organization (and from this organization's teams). */
const remove = authedProcedure.input(removeMemberSchema).handler(async ({ input, context }) => {
  const { organizationId, memberRole, userId } = context.session;
  requirePermission(memberRole, "removeMember");

  const target = await db.query.member.findFirst({
    where: and(eq(member.id, input.memberId), eq(member.organizationId, organizationId)),
  });
  if (!target) throw new ORPCError("NOT_FOUND", { message: "Member not found" });

  if (target.userId === userId) {
    throw new ORPCError("BAD_REQUEST", { message: "You can’t remove yourself" });
  }
  if (!canManageMember(memberRole, toMemberRole(target.role))) {
    throw new ORPCError("FORBIDDEN", { message: "You can’t remove that member" });
  }
  if (toMemberRole(target.role) === "owner") {
    await assertNotLastOwner(organizationId, target.id);
  }

  await db.delete(member).where(eq(member.id, target.id));
  // One seat fewer to bill (`pricing.ts`). Best effort: never throws.
  await billing.syncAgentBilling(organizationId);

  // Only this organization's teams: the user may still belong to teams elsewhere.
  const orgTeams = await db
    .select({ id: team.id })
    .from(team)
    .where(eq(team.organizationId, organizationId));
  if (orgTeams.length > 0) {
    await db.delete(teamMember).where(
      and(
        eq(teamMember.userId, target.userId),
        inArray(
          teamMember.teamId,
          orgTeams.map((t) => t.id),
        ),
      ),
    );
  }

  await emit({
    type: "iam.member.removed",
    organizationId,
    actorUserId: userId,
    payload: { memberId: target.id, userId: target.userId, role: target.role },
  });

  return { success: true };
});

/**
 * Accept an invitation as the signed-in user with the key from its link, and switch to the
 * organization that was joined (see `acceptInvitation`). No MCP tool: the key is in the invitee's
 * email, and accepting is theirs to do in the browser.
 */
const accept = authedProcedure.input(acceptInvitationSchema).handler(async ({ input, context }) => {
  // The session as the database has it, not the cookie's five-minute copy: a session removed a
  // moment ago must not accept.
  const live = await auth.api.getSession({ headers: context.headers, query: { disableCookieCache: true } });
  if (!live || live.user.id !== context.session.userId) {
    throw new ORPCError("UNAUTHORIZED", { message: SIGNED_OUT_BEFORE_ACCEPT_MESSAGE, data: { reason: SIGNED_OUT_REASON } });
  }

  let joined;
  try {
    joined = await acceptInvitation(input.invitationId, { id: context.session.userId }, { key: input.key, sessionId: live.session.id });
  } catch (error) {
    if (error instanceof InvitationAcceptError) {
      throw new ORPCError("BAD_REQUEST", { message: error.message, data: { reason: error.reason } });
    }
    throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "Couldn’t accept the invitation", cause: error });
  }

  await switchSession(context.headers, joined.organizationId, context.session.userId);

  return { organizationId: joined.organizationId, role: joined.role, alreadyMember: joined.alreadyMember, signInsRemoved: joined.signInsRemoved, organizationsDeleted: joined.organizationsDeleted };
});

/** How long "email me the link again" waits before sending the same invitation's link again. */
const LINK_AGAIN_EVERY_MS = 10 * 60 * 1000;

/**
 * "Email me the link again", from the invitation page, signed in or not: the invitation's link,
 * with its key, goes to the invited address only. For a link that lost its `#key=…` part, and for
 * invitations sent before links carried a key. Once per invitation every ten minutes, and the
 * answer is the same whether or not anything was sent. No MCP tool: it is for a person holding an
 * invitation, often signed out, not an action on an organization; owners and admins have
 * `members_resend_invitation`.
 */
const emailLinkAgain = publicProcedure.input(invitationIdSchema).handler(async ({ input }): Promise<{ delivery: "email" | "log" }> => {
  const inv = await db.query.invitation.findFirst({
    where: and(eq(invitation.id, input.invitationId), eq(invitation.status, "pending")),
    columns: { id: true, email: true, role: true, organizationId: true, inviterId: true, expiresAt: true },
  });
  if (!inv || inv.expiresAt < new Date()) return { delivery: invitationDelivery() };

  // Claimed under a lock, so requests at the same moment send one email between them.
  const throttle = `cc-invitation-link-again:${inv.id}`;
  const claimed = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${throttle}))`);
    const recent = await tx.query.verification.findFirst({
      where: and(eq(verification.identifier, throttle), gt(verification.expiresAt, new Date())),
      columns: { id: true },
    });
    if (recent) return false;
    await tx.delete(verification).where(eq(verification.identifier, throttle));
    await tx.insert(verification).values({ id: cuid(), identifier: throttle, value: inv.id, expiresAt: new Date(Date.now() + LINK_AGAIN_EVERY_MS) });
    return true;
  });
  if (!claimed) return { delivery: invitationDelivery() };

  try {
    await sendInvitationLink({ invitationId: inv.id, email: inv.email, role: toMemberRole(inv.role), organizationId: inv.organizationId, inviterId: inv.inviterId });
  } catch (error) {
    console.error("Failed to email the invitation link again", error);
  }
  return { delivery: invitationDelivery() };
});

/** The invited team: the one that was picked, else the organization's first. */
async function resolveInviteTeam(organizationId: string, teamIds: string[]): Promise<string | null> {
  const orgTeams = await db
    .select({ id: team.id })
    .from(team)
    .where(eq(team.organizationId, organizationId))
    .orderBy(team.createdAt);

  if (teamIds.length > 0) {
    const picked = orgTeams.find((t) => teamIds.includes(t.id));
    if (!picked) {
      throw new ORPCError("BAD_REQUEST", { message: "That team doesn’t belong to this organization" });
    }
    return picked.id;
  }

  return orgTeams[0]?.id ?? null;
}

/** Nothing is emailed: a self-hosted console with no email set up writes the link to its log. */
function invitationLinkInLog(): boolean {
  return isSelfHosted() && emailGoesToLog();
}

/** Where the invitation link went, so the page can say so. */
function invitationDelivery(): "email" | "log" {
  return invitationLinkInLog() ? "log" : "email";
}

/**
 * Email an invitation's link to the invited address. The link ends in `#key=…`, the key accepting
 * needs (lib/invitation-key.server.ts); it goes nowhere else, except a self-hosted console's log
 * when it has no email set up (docs/features/self-hosted.md). Throws when the send fails.
 */
async function sendInvitationLink(args: { invitationId: string; email: string; role: MemberRole; organizationId: string; inviterId: string }): Promise<void> {
  const org = await db.query.organization.findFirst({
    where: (o, { eq: equals }) => equals(o.id, args.organizationId),
    columns: { name: true },
  });
  const inviter = await db.query.user.findFirst({
    where: eq(user.id, args.inviterId),
    columns: { name: true, email: true },
  });

  const baseUrl = emailBaseUrl();
  const link = invitationLink(baseUrl, args.invitationId, args.email);

  if (invitationLinkInLog()) console.log(`[invitation] link for ${args.email}: ${link}`);

  await sendEmail(
    args.email,
    `You’ve been invited to join ${org?.name ?? "ControlClaw"}`,
    InvitationTemplate({
      link,
      // The same key as text, for a mail gateway that drops the `#` part of the link.
      code: invitationKey(args.invitationId, args.email),
      role: args.role,
      organizationName: org?.name ?? "a ControlClaw organization",
      inviterName: inviter?.name || inviter?.email || null,
    }),
  );
}

async function createInvitation(args: {
  organizationId: string;
  email: string;
  role: MemberRole;
  teamId: string | null;
  inviterId: string;
}): Promise<string> {
  const invitationId = cuid();
  await db.insert(invitation).values({
    id: invitationId,
    organizationId: args.organizationId,
    email: args.email,
    role: args.role,
    teamId: args.teamId,
    status: "pending",
    expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
    inviterId: args.inviterId,
  });

  try {
    await sendInvitationLink({ invitationId, email: args.email, role: args.role, organizationId: args.organizationId, inviterId: args.inviterId });
  } catch (error) {
    // Nobody got a link, so the row must not survive: a pending invitation nobody can use would
    // make the retry fail with "already pending". Drop it and report the send failure without
    // exposing the provider's wording.
    console.error("Failed to send the invitation email", error);
    await db.delete(invitation).where(eq(invitation.id, invitationId));
    throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "Couldn’t email the invitation. Try again." });
  }

  return invitationId;
}

/** An organization always keeps at least one owner. */
async function assertNotLastOwner(organizationId: string, excludingMemberId: string): Promise<void> {
  const owners = await db
    .select({ id: member.id })
    .from(member)
    .where(and(eq(member.organizationId, organizationId), eq(member.role, "owner")));

  if (owners.filter((o) => o.id !== excludingMemberId).length === 0) {
    throw new ORPCError("BAD_REQUEST", { message: "An organization needs at least one owner" });
  }
}

export const membersRouter = {
  list,
  listInvitations,
  invite,
  resendInvitation,
  revokeInvitation,
  updateRole,
  remove,
  accept,
  emailLinkAgain,
};
