import assert from "node:assert/strict";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { loadPendingSummary, PENDING_SUMMARY_SIZE } from "./requests.rpc";

/** Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(requests)/lib/pending-summary.e2e.test.ts" */

let org = "";

async function main() {
  org = await createThrowawayOrg("pending-summary");
  const at = (min: number) => new Date(Date.now() - min * 60_000);
  await db.insert(permissionRequest).values([
    ...[1, 2, 3, 4, 5].map((m) => ({ id: cuid(), organizationId: org, kind: "payment", title: `pending ${m}`, createdAt: at(m) })),
    { id: cuid(), organizationId: org, kind: "payment", title: "answered", status: "approved", createdAt: at(0) },
    { id: cuid(), organizationId: org, kind: "payment", title: "expired", createdAt: at(0), expiresAt: at(1) },
  ]);
  const { items, count } = await loadPendingSummary(org);
  assert.equal(count, 5);
  assert.equal(items.length, PENDING_SUMMARY_SIZE);
  assert.deepEqual(
    items.map((i) => i.title),
    ["pending 1", "pending 2", "pending 3"],
  );
  console.log("  ✅ the newest three pending requests and the count of all of them; answered and expired left out");
}

main()
  .then(() => console.log("pending-summary e2e: ok"))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (org) await deleteThrowawayOrg(org);
    await pool.end();
  });
