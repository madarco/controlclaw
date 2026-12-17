/**
 * DB-backed test for Settings → Organization: who may rename, what the name is checked against,
 * that the slug never moves, and the activity row a rename leaves.
 * Run: set -a; source .env; set +a; npx tsx -r ./scripts/server-only-shim.cjs "app/(iam)/lib/organization-settings.e2e.test.ts"
 *      (needs the local Postgres)
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { organization } from "@/lib/db/schema/auth";
import { event } from "@/lib/db/schema/events";
import { subscription } from "@/lib/db/schema/payments";
import { deriveRow } from "@/app/(activity)/lib/derive";
import {
  getOrganizationSettings,
  OrganizationRenameError,
  planLabel,
  renameOrganization,
} from "./organization-settings.server";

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
const ORG = `test-org-rename-${suffix}`;
const OTHER = `test-org-rename-other-${suffix}`;
const SLUG = `rename-${suffix}`;
const ACTOR = `test-user-rename-${suffix}`;

async function renamedEvents() {
  return db
    .select({ payload: event.payload, actorUserId: event.actorUserId })
    .from(event)
    .where(and(eq(event.organizationId, ORG), eq(event.type, "iam.organization.renamed")));
}

async function nameOf(id: string) {
  const row = await db.query.organization.findFirst({ where: eq(organization.id, id), columns: { name: true, slug: true } });
  return row!;
}

async function main() {
  await db.insert(organization).values([
    { id: ORG, name: "someone@example.com", slug: SLUG },
    { id: OTHER, name: "Other Org", slug: `other-${suffix}` },
  ]);
  await db.insert(subscription).values({ id: cuid(), plan: "team", referenceId: ORG, status: "active", maxTokens: 0, maxCompute: 0 });

  try {
    await check("settings read back with the plan", async () => {
      const s = await getOrganizationSettings(ORG);
      assert.ok(s);
      assert.equal(s.name, "someone@example.com");
      assert.equal(s.planLabel, "Team");
      assert.ok(s.createdAt instanceof Date);
      assert.equal(await getOrganizationSettings(`missing-${suffix}`), null);
    });

    await check("a cancelled subscription is not the plan", async () => {
      await db.insert(subscription).values({ id: cuid(), plan: "starter", referenceId: OTHER, status: "canceled", maxTokens: 0, maxCompute: 0 });
      const s = await getOrganizationSettings(OTHER);
      assert.equal(s?.planLabel, "No plan yet");
    });

    await check("the plan label never shows a raw price id", async () => {
      assert.equal(planLabel(null), "No plan yet");
      assert.equal(planLabel("starter"), "Solo");
      assert.equal(planLabel("price_unknown123"), "Paid plan");
    });

    await check("an owner renames; the name is trimmed and the slug stays", async () => {
      const r = await renameOrganization({ organizationId: ORG, actorUserId: ACTOR, role: "owner", name: "  Acme Inc  " });
      assert.deepEqual(r, { name: "Acme Inc", changed: true });
      const row = await nameOf(ORG);
      assert.equal(row.name, "Acme Inc");
      assert.equal(row.slug, SLUG);
    });

    await check("the rename leaves one activity row with from/to and the actor", async () => {
      const rows = await renamedEvents();
      assert.equal(rows.length, 1);
      assert.deepEqual(rows[0].payload, { from: "someone@example.com", to: "Acme Inc" });
      assert.equal(rows[0].actorUserId, ACTOR);
    });

    await check("the Activity page reads the row as a person renaming it", async () => {
      const [row] = await renamedEvents();
      const derived = deriveRow({ id: "e", type: "iam.organization.renamed", payload: row.payload, createdAt: new Date(), vmName: null });
      assert.equal(derived.message, "Renamed the organization to Acme Inc");
      assert.equal(derived.source, "user");
    });

    await check("an admin may rename too", async () => {
      const r = await renameOrganization({ organizationId: ORG, actorUserId: ACTOR, role: "admin", name: "Acme Holdings" });
      assert.equal(r.changed, true);
      assert.equal((await nameOf(ORG)).name, "Acme Holdings");
    });

    await check("a member is refused and nothing changes", async () => {
      await assert.rejects(
        () => renameOrganization({ organizationId: ORG, actorUserId: ACTOR, role: "member", name: "Hijacked" }),
        (e: Error) => e instanceof OrganizationRenameError && e.code === "forbidden",
      );
      assert.equal((await nameOf(ORG)).name, "Acme Holdings");
    });

    await check("too short and too long names are refused", async () => {
      for (const name of ["", "   ", " A ", "x".repeat(61)]) {
        await assert.rejects(
          () => renameOrganization({ organizationId: ORG, actorUserId: ACTOR, role: "owner", name }),
          (e: Error) => e instanceof OrganizationRenameError && e.code === "invalid",
          JSON.stringify(name),
        );
      }
      // Exactly at the limits is fine.
      await renameOrganization({ organizationId: ORG, actorUserId: ACTOR, role: "owner", name: "x".repeat(60) });
      await renameOrganization({ organizationId: ORG, actorUserId: ACTOR, role: "owner", name: "Ab" });
      assert.equal((await nameOf(ORG)).name, "Ab");
    });

    await check("saving the same name is a no-op with no activity row", async () => {
      const before = (await renamedEvents()).length;
      const r = await renameOrganization({ organizationId: ORG, actorUserId: ACTOR, role: "owner", name: " Ab " });
      assert.deepEqual(r, { name: "Ab", changed: false });
      assert.equal((await renamedEvents()).length, before);
    });

    await check("only the given organization changes", async () => {
      assert.equal((await nameOf(OTHER)).name, "Other Org");
    });

    await check("an unknown organization is not found", async () => {
      await assert.rejects(
        () => renameOrganization({ organizationId: `missing-${suffix}`, actorUserId: ACTOR, role: "owner", name: "Whatever" }),
        (e: Error) => e instanceof OrganizationRenameError && e.code === "not_found",
      );
    });
  } finally {
    await db.delete(event).where(eq(event.organizationId, ORG));
    await db.delete(subscription).where(eq(subscription.referenceId, ORG));
    await db.delete(subscription).where(eq(subscription.referenceId, OTHER));
    await db.delete(organization).where(eq(organization.id, ORG));
    await db.delete(organization).where(eq(organization.id, OTHER));
  }

  console.log(fails === 0 ? "\nall passed" : `\n${fails} failed`);
  process.exit(fails === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
