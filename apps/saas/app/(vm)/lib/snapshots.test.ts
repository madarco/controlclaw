/**
 * Unit tests for the parts of whole-server snapshots that need no database and no provider: the
 * label scoping, the cost arithmetic, the retention rules, and — against the fake provider — the
 * refusals that keep one environment from touching another's images.
 * Run: npx tsx "app/(vm)/lib/snapshots.test.ts"
 */
import assert from "node:assert/strict";
import {
  HETZNER_SNAPSHOT_EUR_PER_GB_MONTH,
  SNAPSHOT_CAP_PER_VM,
  SNAPSHOT_TTL_DAYS,
  estimateMonthlyCost,
  labelsMatchScope,
  sanitizeLabelValue,
  snapshotEnvironment,
  snapshotExpiry,
  snapshotLabelSelector,
  snapshotLabels,
  snapshotHookEnabled,
  snapshotsOverCap,
  type SnapshotVm,
} from "./snapshot-provider";
import { hetznerSnapshotProvider } from "./snapshot-provider.hetzner";
import { FakeSnapshotProvider } from "./snapshot-provider.fake";

let fails = 0;
const t = (name: string, fn: () => void | Promise<void>) =>
  Promise.resolve()
    .then(fn)
    .then(
      () => console.log(`  ✅ ${name}`),
      (e) => {
        fails++;
        console.log(`  ❌ ${name} — ${(e as Error).message}`);
      },
    );

const box: SnapshotVm = { id: "vm_abc", name: "chatty", organizationId: "org_1", kind: "agent", providerServerId: 101 };
const other: SnapshotVm = { id: "vm_zzz", name: "elsewhere", organizationId: "org_2", kind: "agent", providerServerId: 202 };

async function main() {
  console.log("\nLabels and scoping");

  await t("every image is labelled with the org, the box, its kind, the environment and managed-by", () => {
    const labels = snapshotLabels(box, "production");
    assert.deepEqual(labels, {
      "managed-by": "controlclaw",
      "cc-org": "org_1",
      "cc-vm": "vm_abc",
      "cc-vm-kind": "agent",
      "cc-env": "production",
    });
  });

  await t("a list is always scoped — there is no selector that matches every image", () => {
    const orgWide = snapshotLabelSelector({ organizationId: "org_1", environment: "production" });
    assert.ok(orgWide.includes("managed-by==controlclaw"));
    assert.ok(orgWide.includes("cc-org==org_1"));
    assert.ok(orgWide.includes("cc-env==production"));
    // No box named: the selector still names the org and the environment, never nothing.
    assert.ok(!orgWide.includes("cc-vm=="));
    const boxWide = snapshotLabelSelector({ organizationId: "org_1", vmId: "vm_abc", environment: "production" });
    assert.ok(boxWide.includes("cc-vm==vm_abc"));
  });

  await t("scope check refuses another org, another box and another environment", () => {
    const labels = snapshotLabels(box, "production");
    const scope = { organizationId: "org_1", vmId: "vm_abc", environment: "production" };
    assert.equal(labelsMatchScope(labels, scope), true);
    assert.equal(labelsMatchScope(labels, { ...scope, organizationId: "org_2" }), false, "another org");
    assert.equal(labelsMatchScope(labels, { ...scope, vmId: "vm_zzz" }), false, "another box");
    // The one that matters most: several control planes can share one Hetzner project.
    assert.equal(labelsMatchScope(labels, { ...scope, environment: "development" }), false, "another environment");
    assert.equal(labelsMatchScope({ ...labels, "managed-by": "someone-else" }, scope), false, "not ours at all");
    assert.equal(labelsMatchScope({}, scope), false, "an unlabelled image (e.g. a hand-made one)");
  });

  await t("the base-image build cache is not in scope", () => {
    // scripts/build-base-image.sh labels its snapshots `controlclaw-base` and nothing else.
    assert.equal(
      labelsMatchScope({ "controlclaw-base": "" }, { organizationId: "org_1", vmId: "vm_abc", environment: "production" }),
      false,
    );
  });

  await t("label values are squeezed into what a provider accepts", () => {
    assert.equal(sanitizeLabelValue("preview"), "preview");
    assert.equal(sanitizeLabelValue("marco's box!"), "marco-s-box");
    assert.equal(sanitizeLabelValue("-leading-and-trailing-"), "leading-and-trailing");
    assert.equal(sanitizeLabelValue("x".repeat(80)).length, 63);
    assert.equal(sanitizeLabelValue("!!!"), "unknown");
  });

  await t("the environment comes from the explicit override, then Vercel, then NODE_ENV", () => {
    assert.equal(snapshotEnvironment({ VM_SNAPSHOT_ENVIRONMENT: "marco-dev" } as unknown as NodeJS.ProcessEnv), "marco-dev");
    assert.equal(snapshotEnvironment({ VERCEL_ENV: "preview" } as unknown as NodeJS.ProcessEnv), "preview");
    assert.equal(snapshotEnvironment({ NODE_ENV: "production" } as unknown as NodeJS.ProcessEnv), "production");
    assert.equal(snapshotEnvironment({} as unknown as NodeJS.ProcessEnv), "development");
  });

  console.log("\nCost");

  await t("the monthly cost is size x the one price constant, to the cent", () => {
    assert.equal(estimateMonthlyCost(40, HETZNER_SNAPSHOT_EUR_PER_GB_MONTH), 0.48);
    assert.equal(estimateMonthlyCost(2.3, HETZNER_SNAPSHOT_EUR_PER_GB_MONTH), 0.03);
    assert.equal(estimateMonthlyCost(1000, HETZNER_SNAPSHOT_EUR_PER_GB_MONTH), 11.9);
  });

  await t("an image with no size yet costs nothing, and nothing goes negative", () => {
    assert.equal(estimateMonthlyCost(null, HETZNER_SNAPSHOT_EUR_PER_GB_MONTH), 0);
    assert.equal(estimateMonthlyCost(0, HETZNER_SNAPSHOT_EUR_PER_GB_MONTH), 0);
    assert.equal(estimateMonthlyCost(-5, HETZNER_SNAPSHOT_EUR_PER_GB_MONTH), 0);
  });

  await t("the Hetzner provider names its price and when it was checked", () => {
    const cost = hetznerSnapshotProvider.describeCost({ sizeGb: 40 });
    assert.equal(cost.currency, "EUR");
    assert.equal(cost.pricePerGbMonth, HETZNER_SNAPSHOT_EUR_PER_GB_MONTH);
    assert.equal(cost.monthlyCost, 0.48);
    assert.match(cost.note, /\/GB\/month/);
    assert.match(cost.note, /2026-/, "the note carries the date the price was checked");
  });

  console.log("\nRetention");

  await t("the expiry is the default TTL from when it was taken", () => {
    const at = new Date("2026-09-21T10:00:00Z");
    assert.equal(snapshotExpiry(at).toISOString(), "2026-10-05T10:00:00.000Z");
    assert.equal(SNAPSHOT_TTL_DAYS, 14);
    assert.equal(snapshotExpiry(at, 1).toISOString(), "2026-09-22T10:00:00.000Z");
  });

  await t("a box at or under the cap loses nothing", () => {
    const rows = [1, 2, 3].map((n) => ({ id: `s${n}`, status: "ready", createdAt: new Date(2026, 8, n) }));
    assert.deepEqual(snapshotsOverCap(rows, 3), []);
    assert.deepEqual(snapshotsOverCap(rows.slice(0, 1), 3), []);
    assert.equal(SNAPSHOT_CAP_PER_VM, 3);
  });

  await t("over the cap, the oldest go", () => {
    const rows = [1, 2, 3, 4, 5].map((n) => ({ id: `s${n}`, status: "ready", createdAt: new Date(2026, 8, n) }));
    assert.deepEqual(
      snapshotsOverCap(rows, 3).map((r) => r.id),
      ["s2", "s1"],
    );
  });

  await t("a snapshot still being taken neither counts towards the cap nor gets dropped by it", () => {
    const rows = [
      { id: "new", status: "creating", createdAt: new Date(2026, 8, 9) },
      { id: "a", status: "ready", createdAt: new Date(2026, 8, 3) },
      { id: "b", status: "ready", createdAt: new Date(2026, 8, 2) },
      { id: "c", status: "ready", createdAt: new Date(2026, 8, 1) },
    ];
    // Three good ones and one in flight: nothing is dropped, so a snapshot that may still fail
    // cannot cost you the last good image.
    assert.deepEqual(snapshotsOverCap(rows, 3), []);
  });

  await t("images that are already gone do not hold a slot", () => {
    const rows = [
      { id: "a", status: "ready", createdAt: new Date(2026, 8, 4) },
      { id: "gone", status: "deleted", createdAt: new Date(2026, 8, 3) },
      { id: "old", status: "expired", createdAt: new Date(2026, 8, 2) },
      { id: "broken", status: "failed", createdAt: new Date(2026, 8, 1) },
    ];
    assert.deepEqual(snapshotsOverCap(rows, 1), [], "one good image, cap of one");
  });

  console.log("\nRefusal rules (fake provider)");

  await t("a delete is refused when the image belongs to another environment", async () => {
    const fake = new FakeSnapshotProvider();
    fake.plant("img-prod", box, "production");
    await assert.rejects(
      () => fake.deleteSnapshot({ providerImageId: "img-prod", organizationId: box.organizationId, vmId: box.id, environment: "development" }),
      /refusing to touch it/,
    );
    assert.equal(fake.images.get("img-prod")!.deleted, false, "the image is still there");
  });

  await t("a delete is refused when the image belongs to another org or box", async () => {
    const fake = new FakeSnapshotProvider();
    fake.plant("img-other", other, "production");
    await assert.rejects(
      () => fake.deleteSnapshot({ providerImageId: "img-other", organizationId: box.organizationId, vmId: box.id, environment: "production" }),
      /refusing to touch it/,
    );
  });

  await t("a restore is refused unless the image is finished", async () => {
    const fake = new FakeSnapshotProvider();
    const started = await fake.createSnapshot(box, { label: "l", labels: snapshotLabels(box, "production") });
    const ref = { providerImageId: started.providerImageId, organizationId: box.organizationId, vmId: box.id, environment: "production" };
    await assert.rejects(() => fake.restoreInPlace(box, ref), /only an available image can be restored/);
    fake.finish(started.providerImageId, 40);
    await fake.restoreInPlace(box, ref);
  });

  await t("a list only ever returns this org, this box and this environment", async () => {
    const fake = new FakeSnapshotProvider();
    fake.plant("mine", box, "production");
    fake.plant("other-org", other, "production");
    fake.plant("other-env", box, "development");
    const mine = await fake.listSnapshots({ organizationId: box.organizationId, vmId: box.id, environment: "production" });
    assert.deepEqual(
      mine.map((s) => s.providerImageId),
      ["mine"],
    );
  });

  console.log("\nThe hook flag");

  await t("the hooks are off unless asked for, and can be turned on one at a time", () => {
    const off = [{}, { VM_SNAPSHOT_HOOKS: "" }, { VM_SNAPSHOT_HOOKS: "false" }, { VM_SNAPSHOT_HOOKS: "off" }, { VM_SNAPSHOT_HOOKS: "0" }];
    for (const env of off) {
      assert.equal(snapshotHookEnabled("pre_update", env as unknown as NodeJS.ProcessEnv), false, JSON.stringify(env));
      assert.equal(snapshotHookEnabled("pre_delete", env as unknown as NodeJS.ProcessEnv), false, JSON.stringify(env));
    }
    const only = { VM_SNAPSHOT_HOOKS: "pre_update" } as unknown as NodeJS.ProcessEnv;
    assert.equal(snapshotHookEnabled("pre_update", only), true);
    assert.equal(snapshotHookEnabled("pre_delete", only), false);
    for (const raw of ["all", "true", "1", "pre_update,pre_delete"]) {
      const env = { VM_SNAPSHOT_HOOKS: raw } as unknown as NodeJS.ProcessEnv;
      assert.equal(snapshotHookEnabled("pre_update", env), true, raw);
      assert.equal(snapshotHookEnabled("pre_delete", env), true, raw);
    }
  });

  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  process.exit(fails ? 1 : 0);
}

void main();
