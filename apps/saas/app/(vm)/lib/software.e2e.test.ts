/**
 * DB-backed test for storing what a box says it is running: the ready report, the firewall
 * heartbeat, and the rule that only a changed report is written.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(vm)/lib/software.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as readyPOST } from "@/app/(vm)/api/vm-agent/ready/route";
import { POST as firewallPOST } from "@/app/(vm)/api/vm-agent/firewall/route";
import { getVmSoftware, recordVmSoftware } from "./software.server";

let ORG = "";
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

const agentKeys = generateEd25519Keypair();
const agentId = cuid();
const mitmKeys = generateEd25519Keypair();
const mitmId = cuid();

const AGENT = { version: "0.1.0", commit: "6297c00", builtAt: "2026-09-18T10:00:00Z" };
const RELEASE = {
  commit: "8ae4a29406707fc8510c7027356e374a3b19f1c1",
  commitDate: "2026-09-19T08:11:00Z",
  installedAt: "2026-09-19T09:02:44Z",
};

const row = async (id: string) => (await db.query.vm.findFirst({ where: eq(vm.id, id) }))!;

function readyReq(token: string, body?: unknown): Request {
  return new Request("http://x/api/vm-agent/ready", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function beatReq(token: string, body: unknown): Request {
  return new Request("http://x/api/vm-agent/firewall", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function main() {
  ORG = await createThrowawayOrg("software");
  await db.insert(vm).values([
    {
      id: agentId,
      organizationId: ORG,
      name: `sw-bot-${agentId.slice(0, 6)}`,
      provider: "hetzner",
      status: "initializing",
      role: "openclaw",
      // Unsecured: `/ready` then skips the egress lockdown, which would want the Hetzner API.
      secured: false,
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
      vmPublicKey: agentKeys.publicKey,
    },
    {
      id: mitmId,
      organizationId: ORG,
      name: `sw-mitm-${mitmId.slice(0, 6)}`,
      provider: "hetzner",
      status: "running",
      role: "mitm",
      secured: true,
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
      privateIp: "10.0.0.2",
      vmPublicKey: mitmKeys.publicKey,
    },
  ]);
  const agentToken = () => signJwt({ vmId: agentId }, agentKeys.privateKey);
  const mitmToken = () => signJwt({ vmId: mitmId }, mitmKeys.privateKey);

  await check("a box that has never reported has nothing stored", async () => {
    assert.equal((await row(agentId)).software, null);
    assert.equal(await getVmSoftware(agentId), null);
  });

  await check("a ready report with no body at all still works (an older box)", async () => {
    assert.equal((await readyPOST(readyReq(await agentToken()))).status, 200);
    assert.equal((await row(agentId)).software, null);
  });

  await check("a ready report carrying software stores it", async () => {
    const res = await readyPOST(readyReq(await agentToken(), { software: { agent: AGENT, release: RELEASE, openclaw: "2026.9.14" } }));
    assert.equal(res.status, 200);
    const stored = await row(agentId);
    assert.deepEqual(stored.software, { agent: AGENT, release: RELEASE, openclaw: "2026.9.14" });
    assert.ok(stored.softwareAt, "softwareAt is stamped");
  });

  await check("the same report again does not touch the row", async () => {
    // This is the whole point of the rule: the firewall beats every five seconds, so a write per
    // report would be a write per beat per box, forever, for a value that changes twice a year.
    const before = await row(agentId);
    await readyPOST(readyReq(await agentToken(), { software: { agent: AGENT, release: RELEASE, openclaw: "2026.9.14" } }));
    const after = await row(agentId);
    assert.equal(after.softwareAt?.getTime(), before.softwareAt?.getTime());
  });

  await check("a new release does touch it, and moves the timestamp", async () => {
    const before = await row(agentId);
    const next = { ...RELEASE, commit: "1111111111111111111111111111111111111111", installedAt: "2026-09-20T11:00:00Z" };
    await readyPOST(readyReq(await agentToken(), { software: { agent: AGENT, release: next, openclaw: "2026.9.14" } }));
    const after = await row(agentId);
    assert.equal(after.software?.release?.commit, next.commit);
    assert.ok((after.softwareAt?.getTime() ?? 0) > (before.softwareAt?.getTime() ?? 0));
  });

  await check("a later report with no software keeps what the box last said", async () => {
    const before = await row(agentId);
    await readyPOST(readyReq(await agentToken()));
    assert.deepEqual((await row(agentId)).software, before.software);
  });

  await check("a box cannot store junk: a malformed report is ignored, not written", async () => {
    const before = await row(agentId);
    await readyPOST(readyReq(await agentToken(), { software: { agent: { version: 7 }, release: "main" } }));
    assert.deepEqual((await row(agentId)).software, before.software);
  });

  await check("unknown keys a box invents are dropped before storage", async () => {
    await readyPOST(
      readyReq(await agentToken(), {
        software: { agent: AGENT, release: RELEASE, openclaw: "2026.9.14", sneaky: "x".repeat(4000) },
      }),
    );
    assert.deepEqual(Object.keys((await row(agentId)).software!).sort(), ["agent", "openclaw", "release"]);
  });

  await check("the firewall's heartbeat stores its own software", async () => {
    const res = await firewallPOST(beatReq(await mitmToken(), { proxy: "active", software: { agent: AGENT, release: RELEASE } }));
    assert.equal(res.status, 200);
    const stored = await row(mitmId);
    assert.deepEqual(stored.software, { agent: AGENT, release: RELEASE, openclaw: null });
  });

  await check("a beat with no software does not wipe what the firewall reported", async () => {
    const before = await row(mitmId);
    assert.equal((await firewallPOST(beatReq(await mitmToken(), { proxy: "active" }))).status, 200);
    const after = await row(mitmId);
    assert.deepEqual(after.software, before.software);
    assert.equal(after.softwareAt?.getTime(), before.softwareAt?.getTime());
  });

  await check("a beat repeating the same software leaves the timestamp alone", async () => {
    const before = await row(mitmId);
    await firewallPOST(beatReq(await mitmToken(), { proxy: "active", software: { agent: AGENT, release: RELEASE } }));
    assert.equal((await row(mitmId)).softwareAt?.getTime(), before.softwareAt?.getTime());
  });

  await check("a malformed software field costs the version, never the beat", async () => {
    // The heartbeat is the firewall's only control channel: the route 400s on a validation
    // failure, so a beat rejected over a version string would stop `lastSeenAt` advancing (the
    // console reads "not reporting") and stop commands being handed out.
    const before = await row(mitmId);
    const res = await firewallPOST(
      beatReq(await mitmToken(), { proxy: "active", software: { agent: { version: "x".repeat(500), commit: "", builtAt: 7 } } }),
    );
    assert.equal(res.status, 200);
    const after = await row(mitmId);
    assert.deepEqual(after.software, before.software, "it keeps the last good version");
    assert.ok((after.lastSeenAt?.getTime() ?? 0) >= (before.lastSeenAt?.getTime() ?? 0), "the beat still landed");
    assert.equal(after.serviceStatus, "active");
  });

  await check("a beat that is malformed in a field that matters is still refused", async () => {
    // The tolerance above is scoped to `software`. A beat with no usable proxy state is not a
    // beat, and quietly accepting one would hide a real problem.
    assert.equal((await firewallPOST(beatReq(await mitmToken(), { proxy: "on" }))).status, 400);
  });

  await check("getVmSoftware is the seam the admin pages will read, short commit and all", async () => {
    const view = await getVmSoftware(mitmId);
    assert.equal(view?.release?.shortCommit, "8ae4a29");
    assert.equal(view?.release?.commit, RELEASE.commit);
    assert.equal(view?.openclaw, null);
    assert.ok(view?.reportedAt);
  });

  await check("getVmSoftware on a vm that does not exist is null, not a throw", async () => {
    assert.equal(await getVmSoftware("no-such-vm"), null);
  });

  await check("recordVmSoftware reports back what is now stored", async () => {
    const before = await row(agentId);
    const same = await recordVmSoftware(before, { agent: AGENT, release: RELEASE, openclaw: "2026.9.14" });
    assert.equal(same.at?.getTime(), before.softwareAt?.getTime());
    const changed = await recordVmSoftware(before, { agent: AGENT, release: RELEASE, openclaw: "2026.10.1" });
    assert.equal(changed.software?.openclaw, "2026.10.1");
    assert.ok((changed.at?.getTime() ?? 0) >= (before.softwareAt?.getTime() ?? 0));
  });

  await deleteThrowawayOrg(ORG);
  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  process.exit(fails ? 1 : 0);
}

void main();
