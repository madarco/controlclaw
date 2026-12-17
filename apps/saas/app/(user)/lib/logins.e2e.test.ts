import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { readLogins } from "./logins.server";
import { LOGINS_NEED_UPDATE } from "./logins-availability";

// A running firewall older than 1.3.0 (no `logins` in what it reports): the Secrets page is told to
// update it, at once, and no command is queued for a firewall that would never answer it.
async function main() {
  const org = await createThrowawayOrg("logins");
  const boxId = cuid();
  const actor = { organizationId: org, userId: cuid(), memberRole: "owner" };
  try {
    await db.insert(vm).values({
      id: boxId,
      name: `fw-${boxId}`,
      role: "mitm",
      organizationId: org,
      status: "running",
      provider: "hetzner",
      secured: true,
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
      lastSeenAt: new Date(),
      access: { at: new Date().toISOString(), open: true, teamChat: true, origin: null, freeWindow: false, pending: null, devices: [], deviceCount: 0 },
    });
    const started = Date.now();
    await assert.rejects(readLogins(actor), (e: Error & { code?: string }) => e.code === "PRECONDITION_FAILED" && e.message === LOGINS_NEED_UPDATE);
    assert.ok(Date.now() - started < 5000, "no waiting on a firewall that cannot answer");
    const queued = await db.query.firewallCommand.findMany({ where: and(eq(firewallCommand.mitmVmId, boxId), eq(firewallCommand.action, "logins.read")) });
    assert.equal(queued.length, 0);
    console.log("logins: an online firewall without website logins is told to update passed");
  } finally {
    await deleteThrowawayOrg(org);
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
