import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, cuid, pool } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import {
  generateEd25519Keypair,
  hashBootstrapToken,
} from "@/app/(vm)/lib/crypto";
import { POST } from "./route";
let org = "",
  otherOrg = "";
async function main() {
  org = await createThrowawayOrg("doctor-pin");
  otherOrg = await createThrowawayOrg("doctor-pin-other");
  const agentId = cuid(),
    firewallId = cuid(),
    otherAgentId = cuid();
  const token = randomBytes(32).toString("hex"),
    otherToken = randomBytes(32).toString("hex");
  const keys = generateEd25519Keypair();
  const expiry = new Date(Date.now() + 3600_000);
  const base = {
    provider: "hetzner" as const,
    status: "initializing" as const,
    ramGb: 4,
    zone: "eu" as const,
    serverType: "cx23" as const,
    secured: true,
  };
  await db.insert(vm).values([
    {
      ...base,
      id: agentId,
      name: `pin-agent-${agentId}`,
      organizationId: org,
      role: "openclaw",
      bootstrapTokenHash: hashBootstrapToken(token),
      bootstrapTokenExpiresAt: expiry,
    },
    {
      ...base,
      id: firewallId,
      name: `pin-firewall-${firewallId}`,
      organizationId: org,
      role: "mitm",
      bootstrapTokenHash: hashBootstrapToken(token),
      bootstrapTokenExpiresAt: expiry,
    },
    {
      ...base,
      id: otherAgentId,
      name: `pin-other-${otherAgentId}`,
      organizationId: otherOrg,
      role: "openclaw",
      bootstrapTokenHash: hashBootstrapToken(otherToken),
      bootstrapTokenExpiresAt: expiry,
    },
  ]);
  const request = (id: string, bearer?: string) =>
    POST(
      new Request("https://test/api/vm-agent/doctor-pin", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
        body: JSON.stringify({ vmId: id }),
      }),
    );
  assert.equal((await request(agentId)).status, 401, "missing token");
  assert.equal(
    (await request(agentId, "wrong-token")).status,
    401,
    "wrong token",
  );
  assert.equal(
    (await request(agentId, otherToken)).status,
    401,
    "another organization's token",
  );
  assert.equal(
    (await request(otherAgentId, token)).status,
    401,
    "cannot redirect a valid token to another org",
  );
  assert.equal(
    (await request(firewallId, token)).status,
    401,
    "only an agent may fetch its pin",
  );
  assert.equal(
    (await request(agentId, token)).status,
    503,
    "firewall must register before its pin exists",
  );
  await db
    .update(vm)
    .set({ vmPublicKey: keys.publicKey })
    .where(eq(vm.id, firewallId));
  const response = await request(agentId, token);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { publicKey: keys.publicKey });
  assert.equal(response.headers.get("cache-control"), "no-store");
  await db
    .update(vm)
    .set({ bootstrapTokenExpiresAt: new Date(Date.now() - 1000) })
    .where(eq(vm.id, agentId));
  assert.equal(
    (await request(agentId, token)).status,
    401,
    "expired bootstrap token",
  );
  await db
    .update(vm)
    .set({ bootstrapTokenExpiresAt: expiry, secured: false })
    .where(eq(vm.id, agentId));
  assert.equal((await request(agentId, token)).status, 401, "unsecured agent");
  await db
    .update(vm)
    .set({ secured: true, vmPublicKey: keys.publicKey })
    .where(eq(vm.id, agentId));
  assert.equal(
    (await request(agentId, token)).status,
    401,
    "registered agent cannot reuse bootstrap token even if hash remains",
  );
  await db
    .update(vm)
    .set({ vmPublicKey: null, bootstrapTokenHash: null })
    .where(eq(vm.id, agentId));
  assert.equal(
    (await request(agentId, token)).status,
    401,
    "consumed bootstrap token",
  );
  assert.equal((await request(cuid(), token)).status, 401, "unknown agent");
  console.log(
    "Doctor first-boot pin DB tests passed: authenticated bootstrap, organization binding, firewall registration, expiry and replay after registration.",
  );
}
main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    for (const id of [org, otherOrg]) if (id) await deleteThrowawayOrg(id);
    await pool.end();
  });
