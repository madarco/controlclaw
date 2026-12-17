/**
 * DB-backed test for the two-factor policy: who may require it across an organization, the
 * self-lockout the requirement refuses to cause, what an operator reset clears, and how the
 * Activity page reads the rows that are left behind.
 * Run: set -a; source .env; set +a; npx tsx -r ./scripts/server-only-shim.cjs "app/(iam)/lib/two-factor.e2e.test.ts"
 *      (needs the local Postgres)
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { member, organization, passkey, twoFactor, user } from "@/lib/db/schema/auth";
import { event } from "@/lib/db/schema/events";
import { deriveRow } from "@/app/(activity)/lib/derive";
import { twoFactorRequirementUnmet } from "./two-factor-gate";
import {
  clearTwoFactor,
  listMemberTwoFactorStatus,
  setOrganizationTwoFactorRequirement,
  TwoFactorPolicyError,
} from "./two-factor.server";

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
const ORG = `test-org-2fa-${suffix}`;
const OWNER = `test-user-2fa-owner-${suffix}`;
const MEMBER = `test-user-2fa-member-${suffix}`;

async function requirement() {
  const row = await db.query.organization.findFirst({
    where: eq(organization.id, ORG),
    columns: { requireTwoFactor: true },
  });
  return row!.requireTwoFactor;
}

async function eventsOfType(type: string) {
  return db.select({ payload: event.payload }).from(event).where(and(eq(event.organizationId, ORG), eq(event.type, type)));
}

async function setOwnerTwoFactor(on: boolean) {
  await db.update(user).set({ twoFactorEnabled: on }).where(eq(user.id, OWNER));
}

async function main() {
  await db.insert(organization).values({ id: ORG, name: "2FA Org", slug: `twofa-${suffix}` });
  await db.insert(user).values([
    { id: OWNER, name: "Owner", email: `owner-2fa-${suffix}@test.example.com` },
    { id: MEMBER, name: "", email: `member-2fa-${suffix}@test.example.com` },
  ]);
  await db.insert(member).values([
    { id: cuid(), organizationId: ORG, userId: OWNER, role: "owner" },
    { id: cuid(), organizationId: ORG, userId: MEMBER, role: "member" },
  ]);

  try {
    await check("it starts off, and nobody has a second factor", async () => {
      assert.equal(await requirement(), false);
      const rows = await listMemberTwoFactorStatus(ORG);
      assert.equal(rows.length, 2);
      assert.deepEqual(
        rows.map((r) => r.twoFactorEnabled),
        [false, false],
      );
    });

    await check("an owner without it cannot require it — that would lock them out", async () => {
      await assert.rejects(
        () => setOrganizationTwoFactorRequirement({ organizationId: ORG, actorUserId: OWNER, role: "owner", required: true }),
        (e: Error) => e instanceof TwoFactorPolicyError && e.code === "owner_needs_it_first",
      );
      assert.equal(await requirement(), false);
    });

    await check("an admin and a member are refused outright", async () => {
      await setOwnerTwoFactor(true);
      for (const role of ["admin", "member"] as const) {
        await assert.rejects(
          () => setOrganizationTwoFactorRequirement({ organizationId: ORG, actorUserId: OWNER, role, required: true }),
          (e: Error) => e instanceof TwoFactorPolicyError && e.code === "forbidden",
          role,
        );
      }
      assert.equal(await requirement(), false);
    });

    await check("an owner who has it on may require it", async () => {
      const r = await setOrganizationTwoFactorRequirement({ organizationId: ORG, actorUserId: OWNER, role: "owner", required: true });
      assert.deepEqual(r, { required: true, changed: true });
      assert.equal(await requirement(), true);
      assert.equal((await eventsOfType("iam.two_factor.required")).length, 1);
    });

    await check("setting it to what it already is writes nothing", async () => {
      const r = await setOrganizationTwoFactorRequirement({ organizationId: ORG, actorUserId: OWNER, role: "owner", required: true });
      assert.deepEqual(r, { required: true, changed: false });
      assert.equal((await eventsOfType("iam.two_factor.required")).length, 1);
    });

    await check("turning it off needs no second factor of its own", async () => {
      await setOwnerTwoFactor(false);
      const r = await setOrganizationTwoFactorRequirement({ organizationId: ORG, actorUserId: OWNER, role: "owner", required: false });
      assert.deepEqual(r, { required: false, changed: true });
      assert.equal((await eventsOfType("iam.two_factor.not_required")).length, 1);
    });

    await check("the member list counts passkeys alongside the flag", async () => {
      await db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, MEMBER));
      await db.insert(passkey).values({
        id: cuid(),
        name: "Laptop",
        publicKey: "pk",
        userId: MEMBER,
        credentialID: `cred-${suffix}`,
        counter: 0,
        deviceType: "singleDevice",
        backedUp: false,
      });
      const rows = await listMemberTwoFactorStatus(ORG);
      const theMember = rows.find((r) => r.userId === MEMBER)!;
      assert.equal(theMember.twoFactorEnabled, true);
      assert.equal(theMember.passkeyCount, 1);
      assert.equal(rows.find((r) => r.userId === OWNER)!.passkeyCount, 0);
    });

    await check("a reset clears the secret and the flag, and leaves passkeys alone", async () => {
      await db.insert(twoFactor).values({ id: cuid(), secret: "s", backupCodes: "b", userId: MEMBER });
      assert.equal(await clearTwoFactor(MEMBER), true);

      const row = await db.query.user.findFirst({ where: eq(user.id, MEMBER), columns: { twoFactorEnabled: true } });
      assert.equal(row!.twoFactorEnabled, false);
      const secrets = await db.select().from(twoFactor).where(eq(twoFactor.userId, MEMBER));
      assert.equal(secrets.length, 0);
      // A lost phone is no reason to throw away the hardware key in their pocket.
      const keys = await db.select().from(passkey).where(eq(passkey.userId, MEMBER));
      assert.equal(keys.length, 1);
    });

    await check("resetting an account that had nothing reports that it changed nothing", async () => {
      assert.equal(await clearTwoFactor(MEMBER), false);
      await assert.rejects(
        () => clearTwoFactor(`missing-${suffix}`),
        (e: Error) => e instanceof TwoFactorPolicyError && e.code === "not_found",
      );
    });

    await check("a passkey satisfies the requirement, like everything else says it should", async () => {
      // The rest of the feature calls a passkey both factors at once: `NEVER_CHALLENGED` lets a
      // passkey sign-in through, and the page says so. If the requirement still demanded an
      // authenticator app, somebody with a hardware key would be redirected for ever.
      await db.update(organization).set({ requireTwoFactor: true }).where(eq(organization.id, ORG));
      await db.update(user).set({ twoFactorEnabled: false }).where(eq(user.id, MEMBER));

      // MEMBER still has the passkey added above.
      assert.equal(await twoFactorRequirementUnmet({ userId: MEMBER, organizationId: ORG }), false);
      // OWNER has neither at this point.
      await setOwnerTwoFactor(false);
      assert.equal(await twoFactorRequirementUnmet({ userId: OWNER, organizationId: ORG }), true);

      await db.update(organization).set({ requireTwoFactor: false }).where(eq(organization.id, ORG));
      assert.equal(await twoFactorRequirementUnmet({ userId: OWNER, organizationId: ORG }), false);
    });

    await check("the Activity page reads the requirement rows in plain words", async () => {
      const on = deriveRow({ id: "e1", type: "iam.two_factor.required", payload: {}, createdAt: new Date(), vmName: null });
      assert.match(on.message, /Required two-step sign-in/i);
      assert.equal(on.verdict, "allow");

      const off = deriveRow({ id: "e2", type: "iam.two_factor.not_required", payload: {}, createdAt: new Date(), vmName: null });
      assert.match(off.message, /Stopped requiring/i);
      // Dropping a protection is the one worth a second look in the feed.
      assert.equal(off.verdict, "ask");
    });

    await check("a sign-in with no second factor on a two-factor account stands out", async () => {
      const withCode = deriveRow({
        id: "e3",
        type: "iam.sign_in",
        payload: { method: "two_factor", secondFactor: "totp", twoFactorEnabled: true },
        createdAt: new Date(),
        vmName: null,
      });
      assert.match(withCode.message, /authenticator app/i);
      assert.equal(withCode.verdict, "allow");

      // An account that has two-factor on but got in without one is the shape of a path that
      // slipped past the challenge, so it must not read like an ordinary sign-in.
      const slipped = deriveRow({
        id: "e4",
        type: "iam.sign_in",
        payload: { method: "magic_link", secondFactor: null, twoFactorEnabled: true },
        createdAt: new Date(),
        vmName: null,
      });
      assert.match(slipped.message, /no second factor/i);
      assert.equal(slipped.verdict, "ask");

      const ordinary = deriveRow({
        id: "e5",
        type: "iam.sign_in",
        payload: { method: "magic_link", secondFactor: null, twoFactorEnabled: false },
        createdAt: new Date(),
        vmName: null,
      });
      assert.match(ordinary.message, /single factor/i);
      assert.equal(ordinary.verdict, null);

      const withPasskey = deriveRow({
        id: "e6",
        type: "iam.sign_in",
        payload: { method: "passkey", secondFactor: "passkey", twoFactorEnabled: false },
        createdAt: new Date(),
        vmName: null,
      });
      assert.match(withPasskey.message, /passkey/i);
      assert.equal(withPasskey.verdict, "allow");
    });
  } finally {
    // `user` and `organization` cascade to member, passkey, two_factor and the rest.
    await db.delete(event).where(eq(event.organizationId, ORG));
    await db.delete(user).where(eq(user.id, OWNER));
    await db.delete(user).where(eq(user.id, MEMBER));
    await db.delete(organization).where(eq(organization.id, ORG));
  }

  if (fails > 0) {
    console.error(`\n${fails} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall checks passed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
