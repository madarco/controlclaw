import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { googleAccount } from "@/lib/db/schema/google";
import { connectorConnection } from "@/lib/db/schema/connectors";
import { loadNavAlerts } from "./nav-alerts.server";

/** Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(dashboard)/lib/nav-alerts.e2e.test.ts" */

let org = "";
let other = "";

async function main() {
  org = await createThrowawayOrg("nav-alerts");
  other = await createThrowawayOrg("nav-alerts-other");
  const shared = { provider: "hetzner" as const, ramGb: 4, zone: "eu" as const, serverType: "cx23" as const };
  const agentId = cuid();
  await db.insert(vm).values([
    { ...shared, id: agentId, organizationId: org, name: `nav-agent-${agentId}`, role: "openclaw", status: "running" },
    // A broken firewall is the Firewall page's business, not a dot on Agents.
    { ...shared, id: cuid(), organizationId: org, name: `nav-fw-${agentId}`, role: "mitm", status: "error" },
  ]);
  assert.deepEqual(await loadNavAlerts(org), {});
  console.log("  ✅ nothing broken: no dots, and a failed firewall is not an agent alert");

  await db.update(vm).set({ status: "error" }).where(eq(vm.id, agentId));
  assert.deepEqual(await loadNavAlerts(org), { agents: "err" });
  assert.deepEqual(await loadNavAlerts(other), {});
  console.log("  ✅ an agent in error: red dot on Agents, for its own organization only");

  const connId = cuid();
  await db.insert(connectorConnection).values({ id: connId, organizationId: org, service: "github", authType: "api_key", state: "active" });
  assert.equal((await loadNavAlerts(org)).integrations, undefined);
  await db.update(connectorConnection).set({ state: "failed" }).where(eq(connectorConnection.id, connId));
  assert.equal((await loadNavAlerts(org)).integrations, "warn");
  await db.update(connectorConnection).set({ state: "active" }).where(eq(connectorConnection.id, connId));
  await db.insert(googleAccount).values({ id: cuid(), organizationId: org, state: "failed" });
  assert.deepEqual(await loadNavAlerts(org), { agents: "err", integrations: "warn" });
  console.log("  ✅ a failed app connection or Google account: amber dot on Integrations");
}

main()
  .then(() => console.log("nav alerts e2e: ok"))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (org) await deleteThrowawayOrg(org);
    if (other) await deleteThrowawayOrg(other);
    await pool.end();
  });
