/**
 * DB-backed test for the zone pin: which network zone an organization is confined to, and what a
 * later agent is therefore allowed to pick.
 *
 * This is the rule the whole feature rests on. An org's agents and its firewall share one private
 * network, a Hetzner subnet belongs to exactly one network zone, and a server can only join a
 * network with a subnet in its own zone. So the first box decides, for good.
 *
 * Run: set -a; source apps/saas/.env; set +a; npx tsx -r ./scripts/server-only-shim.cjs "app/(vm)/lib/placement.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { orgPlacement } from "./provisioning";
import { defaultLocationFor } from "@/app/(agents)/lib/placement.server";
import { locationsForPlan } from "./box-sizes";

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

type Row = {
  role: "openclaw" | "mitm";
  location: string | null;
  zone?: "eu" | "usa" | "apac";
  status?: string;
  name?: string;
};

async function seed(organizationId: string, rows: Row[]) {
  for (const [i, r] of rows.entries()) {
    await db.insert(vm).values({
      id: cuid(),
      organizationId,
      name: r.name ?? `${r.role}-${i}-${cuid().slice(0, 6)}`,
      provider: "hetzner",
      status: (r.status ?? "running") as "running",
      role: r.role,
      ramGb: 8,
      zone: r.zone ?? "eu",
      internalZone: r.location,
      serverType: "cx33",
    });
  }
}

const ALL = locationsForPlan(null);

async function main() {
  const orgs: string[] = [];
  const org = async (label: string, rows: Row[]) => {
    const id = await createThrowawayOrg(label);
    orgs.push(id);
    await seed(id, rows);
    return id;
  };

  try {
    await check("an organization with no boxes is not pinned — every location is open", async () => {
      const id = await org("place-empty", []);
      const p = await orgPlacement(id);
      assert.equal(p.zone, null);
      assert.equal(p.pinnedBy, null);
      // And the default lands on the global default rather than anywhere else.
      assert.equal(defaultLocationFor(null, ALL), "nbg1");
    });

    await check("the firewall's location pins the zone, and names itself as the reason", async () => {
      const id = await org("place-fw", [
        { role: "mitm", location: "hel1", name: `mitm-${cuid().slice(0, 8)}` },
        { role: "openclaw", location: "hel1" },
      ]);
      const p = await orgPlacement(id);
      assert.equal(p.zone, "eu-central");
      assert.equal(p.pinnedBy?.role, "mitm", "the firewall owns the network, so it is the authority");
      assert.equal(p.pinnedBy?.location, "hel1");
    });

    await check("the firewall wins even when an agent row is read first", async () => {
      // Insert order puts the agent first on purpose: the answer must not depend on it.
      const id = await org("place-order", [
        { role: "openclaw", location: "fsn1" },
        { role: "mitm", location: "nbg1", name: `mitm-${cuid().slice(0, 8)}` },
      ]);
      const p = await orgPlacement(id);
      assert.equal(p.pinnedBy?.role, "mitm");
      assert.equal(p.pinnedBy?.location, "nbg1");
    });

    await check("an org with only agents (no firewall yet) is still pinned by one of them", async () => {
      const id = await org("place-agent-only", [{ role: "openclaw", location: "ash", zone: "usa" }]);
      const p = await orgPlacement(id);
      assert.equal(p.zone, "us-east");
      assert.equal(p.pinnedBy?.role, "openclaw");
    });

    await check("a US box pins us-east, which has exactly one city in it", async () => {
      const id = await org("place-us", [{ role: "mitm", location: "ash", zone: "usa", name: `mitm-${cuid().slice(0, 8)}` }]);
      const p = await orgPlacement(id);
      assert.equal(p.zone, "us-east");
      // The consequence worth pinning: Hillsboro is us-WEST, so it is not an option for this org.
      assert.equal(defaultLocationFor(p.zone, ALL), "ash");
    });

    await check("a box being deleted does not pin anything", async () => {
      const id = await org("place-deleting", [{ role: "mitm", location: "sin", zone: "apac", status: "deleting", name: `mitm-${cuid().slice(0, 8)}` }]);
      const p = await orgPlacement(id);
      assert.equal(p.zone, null, "a torn-down firewall must not confine the next agent");
    });

    await check("a row written before locations existed reads back as eu-central", async () => {
      // Every such row was created by the old `getLocation("eu")`, which only ever returned nbg1.
      const id = await org("place-legacy", [{ role: "openclaw", location: null, zone: "eu" }]);
      const p = await orgPlacement(id);
      assert.equal(p.zone, "eu-central");
      assert.equal(p.pinnedBy?.location, "nbg1");
    });

    await check("a row with an unreadable location falls back to its recorded region", async () => {
      // Not "unpinned". Reading it as unpinned would let the next agent default to Nuremberg, pass
      // the zone check, and only fail when Hetzner refuses to attach it to a us-east subnet — after
      // the server is paid for. The region is the coarser fact, but it is a fact.
      const id = await org("place-unknown", [{ role: "openclaw", location: "lhr1", zone: "usa" }]);
      const p = await orgPlacement(id);
      assert.equal(p.zone, "us-east");
      assert.equal(p.pinnedBy?.location, "ash");
    });

    await check("the same fallback covers apac", async () => {
      const id = await org("place-unknown-apac", [{ role: "openclaw", location: null, zone: "apac" }]);
      const p = await orgPlacement(id);
      assert.equal(p.zone, "ap-southeast");
      assert.equal(p.pinnedBy?.location, "sin");
    });

    await check("one org's placement never leaks into another's", async () => {
      const a = await org("place-iso-a", [{ role: "mitm", location: "sin", zone: "apac", name: `mitm-${cuid().slice(0, 8)}` }]);
      const b = await org("place-iso-b", []);
      assert.equal((await orgPlacement(a)).zone, "ap-southeast");
      assert.equal((await orgPlacement(b)).zone, null);
    });

    await check("defaultLocationFor never returns a location the plan does not allow", async () => {
      // The entitlement lever is wide open today, so this is asserted against a narrowed list.
      assert.equal(defaultLocationFor("eu-central", ["fsn1", "hel1"]), "fsn1");
      assert.equal(defaultLocationFor(null, ["sin"]), "sin", "no nbg1 on the plan: fall to what there is");
    });
  } finally {
    for (const id of orgs) {
      await db.delete(vm).where(eq(vm.organizationId, id));
      await deleteThrowawayOrg(id);
    }
  }

  console.log(fails === 0 ? "\nplacement: all good" : `\nplacement: ${fails} failing`);
  process.exit(fails === 0 ? 0 : 1);
}

void main();
