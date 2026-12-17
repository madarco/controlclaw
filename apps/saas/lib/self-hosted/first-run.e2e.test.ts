/**
 * A self-hosted console's first run, end to end on an empty database (docs/features/self-hosted.md):
 * nobody can sign up before the setup; the setup needs the newest token and makes the first account,
 * the one organization and its owner; then it is closed, sign-up is closed, an invited address can
 * create its account and joins that organization (and no other), and a second organization is refused.
 *
 * The suite's database is seeded, so it has users and can never be "first". This file makes its own
 * empty PGlite folder, migrates it, and runs against that, whatever `DB_DRIVER` the suite uses. It
 * needs no Postgres.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs lib/self-hosted/first-run.e2e.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, count, eq, like } from "drizzle-orm";

const folder = mkdtempSync(join(tmpdir(), "cc-first-run-"));
const env = {
  DB_DRIVER: "pglite",
  PGLITE_DIR: join(folder, "data"),
  // Anything that bypassed the driver would fail here instead of using another database.
  POSTGRES_URL: "postgresql://first-run:none@127.0.0.1:1/none",
  PGLITE_IDLE_CLOSE_MS: "1000",
  SELF_HOSTED: "true",
  // The invitation links' keys are signed with it (invitation-key.server.ts).
  BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET || "first-run-test-secret-0123456789abcdef",
};
Object.assign(process.env, env);
delete process.env.SELF_HOSTED_DEV;
// No email set up at all: the links go to the log.
for (const k of ["SIMULATE_EMAIL", "RESEND_API_KEY", "SMTP_URL", "SMTP_HOST"]) delete process.env[k];

let fails = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).stack ?? (e as Error).message}`);
  }
}

async function main() {
  const migrated = spawnSync(process.execPath, ["--import", "tsx", "scripts/migrate.ts"], { env: { ...process.env, ...env }, encoding: "utf8" });
  if (migrated.status !== 0) {
    console.log(migrated.stdout, migrated.stderr);
    throw new Error("migrating the empty PGlite folder failed");
  }

  const { auth } = await import("@/lib/auth");
  const { db, cuid } = await import("@/lib/db");
  const { invitation, member, organization, user, verification } = await import("@/lib/db/schema/auth");
  const { getOnboardingState } = await import("@/lib/onboarding");
  const { needsSetup } = await import("./setup-state.server");
  const { completeSetup } = await import("./first-run.server");
  const { hasSetupToken, issueSetupToken } = await import("./setup-token.server");
  const { INVITATION_HEADER, SETUP_DONE_MESSAGE, SETUP_TOKEN_WRONG_MESSAGE, SIGNUP_CLOSED_CODE } = await import("./words");
  const { invitationKey, invitationLink } = await import("../invitation-key.server");
  const { gateUserCreate } = await import("./signup-gate.server");

  const ctx = await auth.$context;
  const origin = new URL(ctx.baseURL).origin;

  const post = (path: string, body: unknown, cookie?: string, extra: Record<string, string> = {}) =>
    auth.handler(
      new Request(`${ctx.baseURL}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin, ...(cookie ? { cookie } : {}), ...extra },
        body: JSON.stringify(body),
      }),
    );
  const cookiesOf = (response: Response) =>
    response.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  const users = async () => (await db.select({ n: count() }).from(user))[0].n;
  const organizations = async () => (await db.select({ n: count() }).from(organization))[0].n;

  const owner = { name: "Jamie Rivera", email: "Owner@Example.test", password: "correct horse battery", organizationName: "Acme Agents" };
  let ownerCookie = "";

  try {
    await check("an empty console needs its setup, and nobody can sign up before it", async () => {
      assert.equal(await needsSetup(), true);
      const res = await post("/sign-up/email", { email: "early@example.test", password: "password123", name: "Early" });
      assert.equal(res.status, 403);
      assert.equal(((await res.json()) as { code?: string }).code, SIGNUP_CLOSED_CODE);
      // An email link for a new address would create an account. It answers as a sent link does,
      // so the endpoint does not say who has an account, and sends and creates nothing.
      const link = await post("/sign-in/magic-link", { email: "early@example.test", callbackURL: "/dashboard" });
      assert.equal(link.status, 200);
      assert.deepEqual(await link.json(), { status: true });
      assert.equal(await users(), 0);
    });

    await check("the setup refuses a wrong token and one that is no longer the newest", async () => {
      const old = issueSetupToken(() => undefined);
      issueSetupToken(() => undefined);
      await assert.rejects(completeSetup({ ...owner, token: "not-the-token" }), { message: SETUP_TOKEN_WRONG_MESSAGE });
      await assert.rejects(completeSetup({ ...owner, token: old }), { message: SETUP_TOKEN_WRONG_MESSAGE });
      assert.equal(await users(), 0);
    });

    await check("the setup makes the owner, the one organization, and closes itself", async () => {
      const token = issueSetupToken(() => undefined);
      await completeSetup({ ...owner, token });
      const row = await db.query.user.findFirst({ where: eq(user.email, owner.email.toLowerCase()) });
      assert.ok(row, "the account exists, its email lower-cased");
      assert.equal(row.emailVerified, true);
      const orgs = await db.select().from(organization);
      assert.equal(orgs.length, 1);
      assert.equal(orgs[0].name, owner.organizationName);
      const [membership] = await db.select().from(member).where(eq(member.userId, row.id));
      assert.equal(membership.organizationId, orgs[0].id);
      assert.equal(membership.role, "owner");
      assert.equal((await getOnboardingState(orgs[0].id))?.status, "completed", "no sign-up wizard after the setup");
      assert.equal(await needsSetup(), false);
      assert.equal(hasSetupToken(), false, "the token is gone");
    });

    await check("a second setup is refused, even with a fresh token", async () => {
      const token = issueSetupToken(() => undefined);
      await assert.rejects(completeSetup({ ...owner, email: "second@example.test", token }), { message: SETUP_DONE_MESSAGE });
      assert.equal(await users(), 1);
    });

    await check("the owner signs in with the password, with no email set up", async () => {
      const res = await post("/sign-in/email", { email: owner.email, password: owner.password });
      assert.equal(res.status, 200);
      ownerCookie = cookiesOf(res);
      assert.match(ownerCookie, /session_token=/);
    });

    await check("sign-up stays closed to an address nobody invited", async () => {
      const res = await post("/sign-up/email", { email: "stranger@example.test", password: "password123", name: "Stranger" });
      assert.equal(res.status, 403);
      const link = await post("/sign-in/magic-link", { email: "stranger@example.test", callbackURL: "/dashboard" });
      assert.equal(link.status, 200, "answers as for an address with an account");
      assert.equal(await db.query.user.findFirst({ where: eq(user.email, "stranger@example.test") }), undefined);
    });

    await check("an invited address creates its account and joins the organization, with no organization of its own", async () => {
      const [org] = await db.select().from(organization);
      const ownerRow = (await db.query.user.findFirst({ where: eq(user.email, owner.email.toLowerCase()) }))!;
      const invitationId = cuid();
      await db.insert(invitation).values({
        id: invitationId,
        organizationId: org.id,
        email: "invited@example.test",
        role: "admin",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
        inviterId: ownerRow.id,
      });
      // The address is not enough, nor is the id: owners and admins read both, and the address is
      // in the events every member reads. Whoever tries them is refused.
      const guessed = await post("/sign-up/email", { email: "invited@example.test", password: "password123", name: "Not Invited" });
      assert.equal(guessed.status, 403, "a sign-up without the invitation's key is refused");
      const listed = await auth.handler(new Request(`${ctx.baseURL}/organization/list-invitations?organizationId=${org.id}`, { headers: { cookie: ownerCookie, origin } }));
      assert.ok(((await listed.json()) as { id: string }[]).some((i) => i.id === invitationId), "the owner can read the id");
      const withId = await post("/sign-up/email", { email: "invited@example.test", password: "password123", name: "Not Invited" }, undefined, { [INVITATION_HEADER]: invitationId });
      assert.equal(withId.status, 403, "the id alone (what a member can read) is refused");
      const wrongKey = await post("/sign-up/email", { email: "invited@example.test", password: "password123", name: "Not Invited" }, undefined, { [INVITATION_HEADER]: `${invitationId}:not-the-key` });
      assert.equal(wrongKey.status, 403);
      const otherKey = await post("/sign-up/email", { email: "invited@example.test", password: "password123", name: "Not Invited" }, undefined, { [INVITATION_HEADER]: `${invitationId}:${invitationKey("another-invitation", "invited@example.test")}` });
      assert.equal(otherKey.status, 403, "another invitation's key does not open this one");
      assert.equal(await db.query.user.findFirst({ where: eq(user.email, "invited@example.test") }), undefined);

      // The link's key, as the invitation page sends it.
      const link = invitationLink("https://console.example.test", invitationId, "invited@example.test");
      const key = new URL(link).hash.replace(/^#key=/, "");
      assert.ok(key.length > 20 && !link.includes("?"), "the key is only after #");
      const res = await post("/sign-up/email", { email: "invited@example.test", password: "password123", name: "Invited" }, undefined, { [INVITATION_HEADER]: `${invitationId}:${key}` });
      assert.equal(res.status, 200, `sign-up answered ${res.status}`);
      const signIn = await post("/sign-in/email", { email: "invited@example.test", password: "password123" });
      assert.equal(signIn.status, 200, `sign-in answered ${signIn.status}`);

      const invited = (await db.query.user.findFirst({ where: eq(user.email, "invited@example.test") }))!;
      assert.equal(invited.emailVerified, true);
      const memberships = await db.select().from(member).where(eq(member.userId, invited.id));
      assert.equal(memberships.length, 1);
      assert.equal(memberships[0].organizationId, org.id);
      assert.equal(memberships[0].role, "admin");
      assert.equal(await organizations(), 1);
      const [inv] = await db.select().from(invitation).where(and(eq(invitation.id, invitationId)));
      assert.equal(inv.status, "accepted");
    });

    await check("a Google or GitHub create for an invited address needs the provider's confirmed address, and is not marked confirmed here", async () => {
      const [org] = await db.select().from(organization);
      const ownerRow = (await db.query.user.findFirst({ where: eq(user.email, owner.email.toLowerCase()) }))!;
      await db.insert(invitation).values({
        id: cuid(),
        organizationId: org.id,
        email: "oauth@example.test",
        role: "member",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
        inviterId: ownerRow.id,
      });
      await assert.rejects(gateUserCreate({ email: "oauth@example.test", emailVerified: false }, { path: "/callback/:id" }), { message: /Sign-up is closed/ });
      assert.equal(await gateUserCreate({ email: "oauth@example.test", emailVerified: true }, { path: "/callback/:id" }), undefined);
      await assert.rejects(gateUserCreate({ email: "nobody@example.test", emailVerified: true }, { path: "/callback/:id" }), { message: /Sign-up is closed/ });
    });

    await check("an invitee who signs in with the email link from the log joins, confirmed", async () => {
      const [org] = await db.select().from(organization);
      const ownerRow = (await db.query.user.findFirst({ where: eq(user.email, owner.email.toLowerCase()) }))!;
      const email = "linked@example.test";
      await db.insert(invitation).values({
        id: cuid(),
        organizationId: org.id,
        email,
        role: "member",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
        inviterId: ownerRow.id,
      });
      const sent = await post("/sign-in/magic-link", { email, callbackURL: "/dashboard" });
      assert.equal(sent.status, 200);
      const rows = await db.select().from(verification).where(like(verification.value, `%${email}%`));
      const token = rows.map((r) => r.identifier.replace(/^magic-link:/, "")).find(Boolean);
      assert.ok(token, "the link's token is stored");
      const opened = await auth.handler(new Request(`${ctx.baseURL}/magic-link/verify?token=${encodeURIComponent(token)}&callbackURL=%2Fdashboard`, { headers: { origin } }));
      assert.ok(opened.status < 400, `magic-link/verify answered ${opened.status}`);
      const row = (await db.query.user.findFirst({ where: eq(user.email, email) }))!;
      assert.equal(row.emailVerified, true);
      const [membership] = await db.select().from(member).where(eq(member.userId, row.id));
      assert.equal(membership?.organizationId, org.id);
      assert.equal(membership?.role, "member");
    });

    await check("a second organization is refused", async () => {
      const res = await post("/organization/create", { name: "Another", slug: "another" }, ownerCookie);
      assert.equal(res.status, 403);
      assert.equal(await organizations(), 1);
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }

  console.log(fails ? `\n${fails} failed` : "\nall passed");
  process.exit(fails ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  rmSync(folder, { recursive: true, force: true });
  process.exit(1);
});
