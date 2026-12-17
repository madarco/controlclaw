/**
 * DB-backed test for the IAM control-plane logic: a user belongs to several organizations, an
 * invitation is only accepted by the signed-in invitee, and expired/revoked/foreign links are
 * refused.
 * Run: set -a; source .env; set +a; npx tsx -r ./scripts/server-only-shim.cjs "app/(iam)/lib/iam.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { invitation, member, organization, team, teamMember, user } from "@/lib/db/schema/auth";
import { acceptInvitation, getInvitationWithDetails, InvitationAcceptError } from "@/app/(auth)/lib/invite-acceptance";
import { invitationKey } from "@/lib/invitation-key.server";

/** What the invitation page sends: the link's key, in a session that began with no email link. */
const withKey = (invitationId: string, email: string) => ({ key: invitationKey(invitationId, email), sessionId: "test-session" });

let fails = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
}

const suffix = cuid().slice(0, 8);
const ORG_A = `test-org-iam-a-${suffix}`;
const ORG_B = `test-org-iam-b-${suffix}`;
const TEAM_A = `test-team-iam-a-${suffix}`;
const TEAM_B = `test-team-iam-b-${suffix}`;
const INVITER = `test-user-iam-inviter-${suffix}`;
const INVITEE = `test-user-iam-invitee-${suffix}`;
const INVITEE_EMAIL = `invitee-${suffix}@test.example.com`;
const OUTSIDER = `test-user-iam-outsider-${suffix}`;

async function setup() {
  await db.insert(organization).values([
    { id: ORG_A, name: "IAM A", slug: ORG_A },
    { id: ORG_B, name: "IAM B", slug: ORG_B },
  ]);
  await db.insert(team).values([
    { id: TEAM_A, name: "Team A", organizationId: ORG_A },
    { id: TEAM_B, name: "Team B", organizationId: ORG_B },
  ]);
  await db.insert(user).values([
    { id: INVITER, name: "Inviter", email: `inviter-${suffix}@test.example.com`, emailVerified: true },
    { id: INVITEE, name: "Invitee", email: INVITEE_EMAIL, emailVerified: true },
    { id: OUTSIDER, name: "Outsider", email: `outsider-${suffix}@test.example.com`, emailVerified: true },
  ]);
  await db.insert(member).values({ id: cuid(), organizationId: ORG_A, userId: INVITER, role: "owner" });
  await db.insert(teamMember).values({ id: cuid(), teamId: TEAM_A, userId: INVITER });
  // The invitee already owns an organization of their own — joining a second one is the point.
  await db.insert(member).values({ id: cuid(), organizationId: ORG_B, userId: INVITEE, role: "owner" });
  await db.insert(teamMember).values({ id: cuid(), teamId: TEAM_B, userId: INVITEE });
}

async function teardown() {
  await db.delete(organization).where(eq(organization.id, ORG_A));
  await db.delete(organization).where(eq(organization.id, ORG_B));
  for (const id of [INVITER, INVITEE, OUTSIDER]) {
    await db.delete(user).where(eq(user.id, id));
  }
}

async function makeInvitation(over: Partial<typeof invitation.$inferInsert> = {}): Promise<string> {
  const id = cuid();
  await db.insert(invitation).values({
    id,
    organizationId: ORG_A,
    email: INVITEE_EMAIL,
    role: "member",
    teamId: TEAM_A,
    status: "pending",
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    inviterId: INVITER,
    ...over,
  });
  return id;
}

async function main() {
  await setup();

  await check("a pending invitation reads back with its organization and team", async () => {
    const id = await makeInvitation();
    const result = await getInvitationWithDetails(id);
    assert.ok(!("error" in result));
    assert.equal(result.invitation.organizationName, "IAM A");
    assert.equal(result.invitation.teamName, "Team A");
    assert.equal(result.invitation.role, "member");
  });

  await check("an expired invitation is refused", async () => {
    const id = await makeInvitation({ expiresAt: new Date(Date.now() - 1000) });
    const result = await getInvitationWithDetails(id);
    assert.ok("error" in result);
    assert.equal(result.error.type, "expired");
    await assert.rejects(() => acceptInvitation(id, { id: INVITEE }, withKey(id, INVITEE_EMAIL)), InvitationAcceptError);
  });

  await check("a revoked invitation is refused", async () => {
    const id = await makeInvitation({ status: "cancelled" });
    const result = await getInvitationWithDetails(id);
    assert.ok("error" in result);
    assert.equal(result.error.type, "cancelled");
  });

  await check("an unknown id is refused", async () => {
    const result = await getInvitationWithDetails(`missing-${suffix}`);
    assert.ok("error" in result);
    assert.equal(result.error.type, "not_found");
  });

  await check("somebody else's session cannot accept the invitation", async () => {
    const id = await makeInvitation();
    await assert.rejects(
      () => acceptInvitation(id, { id: OUTSIDER }, withKey(id, INVITEE_EMAIL)),
      (error: Error) => error instanceof InvitationAcceptError && /was sent to/.test(error.message),
    );
    // Still pending: a failed attempt must not consume the invitation.
    const row = await db.query.invitation.findFirst({ where: eq(invitation.id, id), columns: { status: true } });
    assert.equal(row?.status, "pending");
    // And the outsider joined nothing.
    const joined = await db.query.member.findFirst({
      where: and(eq(member.organizationId, ORG_A), eq(member.userId, OUTSIDER)),
    });
    assert.equal(joined, undefined);
  });

  await check("the invitee joins the second organization, keeping the first", async () => {
    const id = await makeInvitation();
    const joined = await acceptInvitation(id, { id: INVITEE }, withKey(id, INVITEE_EMAIL));
    assert.equal(joined.organizationId, ORG_A);
    assert.equal(joined.role, "member");
    assert.equal(joined.alreadyMember, false);

    const memberships = await db.query.member.findMany({ where: eq(member.userId, INVITEE) });
    assert.equal(memberships.length, 2, "belongs to both organizations");
    assert.equal(memberships.find((m) => m.organizationId === ORG_A)?.role, "member");
    assert.equal(memberships.find((m) => m.organizationId === ORG_B)?.role, "owner");

    // A team in the new organization, so the session's activeTeamId has somewhere to point.
    const teams = await db
      .select({ teamId: teamMember.teamId })
      .from(teamMember)
      .innerJoin(team, eq(teamMember.teamId, team.id))
      .where(and(eq(teamMember.userId, INVITEE), eq(team.organizationId, ORG_A)));
    assert.deepEqual(
      teams.map((t) => t.teamId),
      [TEAM_A],
    );

    const row = await db.query.invitation.findFirst({ where: eq(invitation.id, id), columns: { status: true } });
    assert.equal(row?.status, "accepted");
  });

  await check("accepting twice is harmless and adds no second membership", async () => {
    const id = await makeInvitation();
    const again = await acceptInvitation(id, { id: INVITEE }, withKey(id, INVITEE_EMAIL));
    assert.equal(again.alreadyMember, true);
    const memberships = await db.query.member.findMany({
      where: and(eq(member.userId, INVITEE), eq(member.organizationId, ORG_A)),
    });
    assert.equal(memberships.length, 1);
  });

  await check("an invitation with no team lands the member in the organization's first team", async () => {
    const id = await makeInvitation({ email: `outsider-${suffix}@test.example.com`, teamId: null });
    await acceptInvitation(id, { id: OUTSIDER }, withKey(id, `outsider-${suffix}@test.example.com`));
    const teams = await db
      .select({ teamId: teamMember.teamId })
      .from(teamMember)
      .innerJoin(team, eq(teamMember.teamId, team.id))
      .where(and(eq(teamMember.userId, OUTSIDER), eq(team.organizationId, ORG_A)));
    assert.deepEqual(
      teams.map((t) => t.teamId),
      [TEAM_A],
    );
  });

  await teardown();
  console.log(fails === 0 ? "\nAll IAM tests passed" : `\n${fails} test(s) failed`);
  process.exit(fails === 0 ? 0 : 1);
}

main().catch(async (error) => {
  console.error(error);
  await teardown().catch(() => {});
  process.exit(1);
});
