/**
 * Test-only DB seeding for the cc-perm smoke (packages/cc-perm/smoke/run-ccperm.sh).
 * Uses drizzle so multi-line PEM + jsonb insert cleanly.
 *
 *   tsx fullloop-db.ts seed <vmId> <pubKeyPath> <storeJsonPath>
 *   tsx fullloop-db.ts teardown <vmId>
 */
import { readFileSync } from "node:fs";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { egressRule, mitmStore } from "@/lib/db/schema/mitm";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { agentActivity } from "@/lib/db/schema/activity";
import { and, eq, sql } from "drizzle-orm";

const ORG = "test-org";
const [cmd, vmId, pubKeyPath, storeJsonPath] = process.argv.slice(2);

async function seed() {
  const publicKey = readFileSync(pubKeyPath, "utf8");
  const record = JSON.parse(readFileSync(storeJsonPath, "utf8"));

  const inserted = await db
    .insert(vm)
    .values({
      id: vmId,
      organizationId: ORG,
      name: "mitm-e2e",
      provider: "hetzner",
      status: "running",
      // The mitm-agent runs on the mitm box; the store endpoint is role-gated to mitm.
      role: "mitm",
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
      vmPublicKey: publicKey,
    })
    .onConflictDoNothing()
    .returning({ id: vm.id });
  // One firewall per organization (`vm_one_mitm_per_org`): with another firewall row in place (the
  // seeded `test-vm-mitm`, or one a killed run left) nothing is written, and every box token the
  // smoke signs gets a 401.
  if (inserted.length === 0) {
    const other = await db.query.vm.findFirst({ where: and(eq(vm.organizationId, ORG), eq(vm.role, "mitm")) });
    throw new Error(
      `${ORG} already has a firewall row (${other?.id ?? "unknown"}); delete it first (pnpm db:seed puts the seeded test-vm-mitm back)`,
    );
  }

  await db
    .insert(mitmStore)
    .values({ organizationId: ORG, version: record.version, record })
    .onConflictDoUpdate({
      target: mitmStore.organizationId,
      set: { version: record.version, record },
    });

  await db
    .insert(egressRule)
    .values([
      { id: `fl-r1-${vmId}`, organizationId: ORG, name: "fl-e2e-block", matchDomain: "blocked.test", effect: "block", priority: 10, enabled: true },
      { id: `fl-r2-${vmId}`, organizationId: ORG, name: "fl-e2e-allow", matchDomain: "*", effect: "allow", priority: 1000, enabled: true },
    ])
    .onConflictDoNothing();

  console.log("seeded");
}

// mkreq <vmId> <permissionId> — insert a pending permission_request (for the cc-perm smoke)
async function mkreq() {
  const permissionId = pubKeyPath;
  await db.insert(permissionRequest).values({
    id: `ccperm-${permissionId}`.slice(0, 60),
    organizationId: ORG,
    vmId,
    kind: "access",
    title: "cc-perm test",
    detail: [],
    externalId: permissionId,
    status: "pending",
  });
  console.log(`created pending request for ${permissionId}`);
}

// approve <permissionIdHash> — simulate a dashboard approval (real path: resolvePermissionRequest)
async function approve() {
  const permissionId = pubKeyPath; // arg 2 reused as the proxy permission_id
  const res = await db
    .update(permissionRequest)
    .set({ status: "approved" })
    .where(and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.externalId, permissionId)))
    .returning({ id: permissionRequest.id });
  console.log(res.length ? `approved ${permissionId}` : `no request for ${permissionId}`);
}

async function teardown() {
  await db.delete(egressRule).where(eq(egressRule.id, `fl-r1-${vmId}`));
  await db.delete(egressRule).where(eq(egressRule.id, `fl-r2-${vmId}`));
  // The store is the org's: only when this run's box was the org's firewall (a seed that refused
  // leaves the seeded firewall and its store alone).
  if (await db.query.vm.findFirst({ where: eq(vm.id, vmId) })) {
    await db.delete(mitmStore).where(eq(mitmStore.organizationId, ORG));
  }
  await db.delete(permissionRequest).where(eq(permissionRequest.vmId, vmId));
  // Network rows shipped by this (mitm) box during the run.
  await db.delete(agentActivity).where(and(eq(agentActivity.organizationId, ORG), sql`${agentActivity.detail}->>'proxyVmId' = ${vmId}`));
  await db.delete(vm).where(eq(vm.id, vmId));
  console.log("torn down");
}

const run =
  cmd === "teardown" ? teardown : cmd === "approve" ? approve : cmd === "mkreq" ? mkreq : seed;
run()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
