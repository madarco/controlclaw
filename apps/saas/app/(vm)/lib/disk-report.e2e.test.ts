/**
 * DB-backed test for what a box is told when it reports on its disk: who may open it, and when to
 * come back.
 *
 * The "when to come back" half is T-95. A box that has just been created is not in its partner's
 * list yet, because the partner only asks once a minute — so the partner turns its first request
 * away and the owner sees "Disk pairing … waited for it to finish setting up". The control plane is
 * the one that knows a box was just made, so it is the one that asks for a faster beat.
 *
 * Needs only the local Postgres.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(vm)/lib/disk-report.e2e.test.ts"
 */
import { diskLockedUnpaired, diskPairing } from "./disk-pairing";
import { sealedTo } from "@controlclaw/backup-envelope";
import { recordDiskReport } from "./disk-encryption";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signEd } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { POST as diskPOST } from "@/app/(vm)/api/vm-agent/disk/route";
import {
  DISK_REPORT_FAST_MS,
  DISK_REPORT_FAST_WINDOW_MS,
  DISK_REPORT_SLOW_MS,
  diskReportReply,
  partnersFor,
} from "./disk-encryption";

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

async function makeBox(org: string, opts: { role: "openclaw" | "mitm" | "gbrain"; createdAt: Date; thumbprint?: string | null; privateIp?: string | null }) {
  const id = cuid();
  await db.insert(vm).values({
    id,
    organizationId: org,
    name: `${opts.role}-${id.slice(0, 6)}`,
    provider: "hetzner",
    status: "running",
    role: opts.role,
    secured: true,
    ramGb: 4,
    zone: "eu",
    serverType: "cx23",
    createdAt: opts.createdAt,
    privateIp: opts.privateIp === undefined ? "10.0.0.9" : opts.privateIp,
    diskTangThumbprint: opts.thumbprint === undefined ? "thumb-abc" : opts.thumbprint,
  });
  return id;
}

async function main() {
  const ORG = await createThrowawayOrg("disk-report");
  const now = new Date("2026-09-29T12:00:00Z");
  const old = new Date(now.getTime() - 24 * 3600_000);

  const firewall = await makeBox(ORG, { role: "mitm", createdAt: old, privateIp: "10.0.0.2" });
  const agent = await makeBox(ORG, { role: "openclaw", createdAt: old, privateIp: "10.0.0.3" });

  console.log("disk report — who may open this box");

  await check("an agent's partner is the firewall, and only the firewall", async () => {
    const { partners } = await diskReportReply({ id: agent, organizationId: ORG, role: "openclaw" }, now);
    assert.equal(partners.length, 1);
    assert.equal(partners[0]!.ip, "10.0.0.2");
    assert.equal(partners[0]!.role, "mitm");
  });

  await check("the firewall's partners are the org's agents", async () => {
    const { partners } = await diskReportReply({ id: firewall, organizationId: ORG, role: "mitm" }, now);
    assert.deepEqual(partners.map((p) => p.ip), ["10.0.0.3"]);
  });

  await check("a box that has not said what its tang key is cannot be bound to", async () => {
    const mute = await makeBox(ORG, { role: "openclaw", createdAt: old, privateIp: "10.0.0.4", thumbprint: null });
    const { partners } = await diskReportReply({ id: firewall, organizationId: ORG, role: "mitm" }, now);
    assert.deepEqual(partners.map((p) => p.ip).sort(), ["10.0.0.3"], "a box with no thumbprint was offered as a partner");
    await db.delete(vm).where(eq(vm.id, mute));
  });

  await check("partnersFor still answers the same thing", async () => {
    const viaReply = (await diskReportReply({ id: agent, organizationId: ORG, role: "openclaw" }, now)).partners;
    assert.deepEqual(await partnersFor({ id: agent, organizationId: ORG, role: "openclaw" }), viaReply);
  });

  console.log("\ndisk report — the org's brain (docs/plans/gbrain.md §4)");

  const brain = await makeBox(ORG, { role: "gbrain", createdAt: old, privateIp: "10.0.0.8" });

  await check("a brain's partner is the firewall, and only the firewall", async () => {
    const { partners } = await diskReportReply({ id: brain, organizationId: ORG, role: "gbrain" }, now);
    assert.deepEqual(partners.map((p) => [p.ip, p.role]), [["10.0.0.2", "mitm"]]);
  });

  await check("the firewall holds a slot for the brain next to its agents'", async () => {
    // Without this a firewall reboot has one fewer box that can open it, and the brain's own disk
    // has no one holding its key at all.
    const { partners } = await diskReportReply({ id: firewall, organizationId: ORG, role: "mitm" }, now);
    assert.deepEqual(partners.map((p) => p.ip).sort(), ["10.0.0.3", "10.0.0.8"]);
  });

  await check("an agent is never paired with the brain", async () => {
    // Agent <-> brain would let a compromised agent box open the org's brain disk.
    const { partners } = await diskReportReply({ id: agent, organizationId: ORG, role: "openclaw" }, now);
    assert.deepEqual(partners.map((p) => p.ip), ["10.0.0.2"]);
  });

  await db.delete(vm).where(eq(vm.id, brain));

  console.log("\ndisk report — when to come back");

  await check("a settled organization is asked back once a minute", async () => {
    const { nextReportMs } = await diskReportReply({ id: firewall, organizationId: ORG, role: "mitm" }, now);
    assert.equal(nextReportMs, DISK_REPORT_SLOW_MS);
  });

  await check("a new agent makes the FIREWALL come back in seconds", async () => {
    const fresh = await makeBox(ORG, { role: "openclaw", createdAt: new Date(now.getTime() - 30_000), privateIp: "10.0.0.5" });
    // The firewall is the box that has to notice, and it is not the new one — which is exactly why
    // the window is "anything in the organization" rather than "this box".
    const { nextReportMs } = await diskReportReply({ id: firewall, organizationId: ORG, role: "mitm" }, now);
    assert.equal(nextReportMs, DISK_REPORT_FAST_MS);
    await db.delete(vm).where(eq(vm.id, fresh));
  });

  await check("and stops once the new box is no longer new", async () => {
    const stale = await makeBox(ORG, {
      role: "openclaw",
      createdAt: new Date(now.getTime() - DISK_REPORT_FAST_WINDOW_MS - 1000),
      privateIp: "10.0.0.6",
    });
    const { nextReportMs } = await diskReportReply({ id: firewall, organizationId: ORG, role: "mitm" }, now);
    assert.equal(nextReportMs, DISK_REPORT_SLOW_MS);
    await db.delete(vm).where(eq(vm.id, stale));
  });

  await check("a box being deleted does not hold the whole org at the fast beat", async () => {
    const dying = await makeBox(ORG, { role: "openclaw", createdAt: new Date(now.getTime() - 30_000), privateIp: "10.0.0.7" });
    await db.update(vm).set({ status: "deleting" }).where(eq(vm.id, dying));
    const { nextReportMs } = await diskReportReply({ id: firewall, organizationId: ORG, role: "mitm" }, now);
    assert.equal(nextReportMs, DISK_REPORT_SLOW_MS);
    await db.delete(vm).where(eq(vm.id, dying));
  });

  await check("another organization's new box is not this one's business", async () => {
    const OTHER = await createThrowawayOrg("disk-report-other");
    await makeBox(OTHER, { role: "openclaw", createdAt: new Date(now.getTime() - 10_000), privateIp: "10.1.0.2" });
    const { nextReportMs } = await diskReportReply({ id: firewall, organizationId: ORG, role: "mitm" }, now);
    assert.equal(nextReportMs, DISK_REPORT_SLOW_MS);
    await db.delete(vm).where(eq(vm.organizationId, OTHER));
    await deleteThrowawayOrg(OTHER);
  });

  console.log("\ndisk report — the reply the box actually reads");

  await check("the route answers with partners AND nextReportMs", async () => {
    // The whole point of asserting this at the route rather than the function: `nextReportMs` is
    // the contract with `cc-secure-daemon`, which lives in another repository and reads this field
    // by name. A rename here is silent until a box stops pairing quickly.
    const box = await makeBox(ORG, { role: "openclaw", createdAt: new Date(), privateIp: "10.0.0.8" });
    const identity = generateKeyPairSync("ed25519");
    const boxKey = generateKeyPairSync("ed25519");
    await db
      .update(vm)
      .set({ vmPublicKey: boxKey.publicKey.export({ type: "spki", format: "pem" }).toString() })
      .where(eq(vm.id, box));

    const report = { locked: false, thumbprint: "thumb-new" };
    const signed = `${box}|${JSON.stringify(report)}|${JSON.stringify([])}`;
    const body = {
      vm_id: box,
      identity_public_key: identity.publicKey.export({ type: "spki", format: "pem" }).toString(),
      signature: signEd(null, Buffer.from(signed, "utf8"), identity.privateKey).toString("base64"),
      vm_signature: signEd(null, Buffer.from(signed, "utf8"), boxKey.privateKey).toString("base64"),
      report,
    };
    const res = await diskPOST(
      new Request("http://x/api/vm-agent/disk", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    assert.equal(res.status, 200, "the report was refused");
    const json = (await res.json()) as { ok?: boolean; partners?: unknown[]; nextReportMs?: number };
    assert.equal(json.ok, true);
    assert.ok(Array.isArray(json.partners), "no partner list");
    // This box was made just now, so the organization is "new" and the beat is the fast one.
    assert.equal(json.nextReportMs, DISK_REPORT_FAST_MS, "the box is not told to come back sooner");
    await db.delete(vm).where(eq(vm.id, box));
  });

  await check("the recovery key a box names in its sealed passphrase is stored as sent, and a later seal replaces it", async () => {
    const box = await makeBox(ORG, { role: "openclaw", createdAt: new Date(), privateIp: "10.0.0.32" });
    const identity = generateKeyPairSync("ed25519");
    const boxKey = generateKeyPairSync("ed25519");
    await db.update(vm).set({ vmPublicKey: boxKey.publicKey.export({ type: "spki", format: "pem" }).toString() }).where(eq(vm.id, box));
    const post = async (report: Record<string, unknown>) => {
      const signed = `${box}|${JSON.stringify(report)}|${JSON.stringify([])}`;
      const res = await diskPOST(
        new Request("http://x/api/vm-agent/disk", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            vm_id: box,
            identity_public_key: identity.publicKey.export({ type: "spki", format: "pem" }).toString(),
            signature: signEd(null, Buffer.from(signed, "utf8"), identity.privateKey).toString("base64"),
            vm_signature: signEd(null, Buffer.from(signed, "utf8"), boxKey.privateKey).toString("base64"),
            report,
          }),
        }),
      );
      assert.equal(res.status, 200);
      return (await db.query.vm.findFirst({ where: eq(vm.id, box), columns: { diskRecoveryBlob: true } }))?.diskRecoveryBlob;
    };
    const sealed = { v: 1, eph: "e", iv: "i", ct: "c" };
    // An older box: no tag, and none is made up.
    assert.equal(sealedTo(await post({ locked: false, sealed })), null);
    // A newer one names the key; the row holds the blob as the box sent it.
    const named = await post({ locked: false, sealed: { ...sealed, to: "sha256:0006bb1c1b76749b" } });
    assert.deepEqual(named, { ...sealed, to: "sha256:0006bb1c1b76749b" });
    assert.equal(sealedTo(named), "sha256:0006bb1c1b76749b");
    // Sealed again to another key: the row follows. A report with no blob (a locked box) keeps what is there.
    assert.equal(sealedTo(await post({ locked: false, sealed: { ...sealed, to: "sha256:9c41d07be2a35f18" } })), "sha256:9c41d07be2a35f18");
    assert.equal(sealedTo(await post({ locked: true })), "sha256:9c41d07be2a35f18");
    await db.delete(vm).where(eq(vm.id, box));
  });

  await check("the number of partners a box reports is kept, and a locked box's report does not blank it", async () => {
    const box = await makeBox(ORG, { role: "openclaw", createdAt: new Date(), privateIp: "10.0.0.31" });
    const said = async (report: Record<string, unknown>) => {
      assert.equal(await recordDiskReport(box, { locked: false, ...report }, { publicKey: null, unlockIdentity: null }), true);
      const row = await db.query.vm.findFirst({ where: eq(vm.id, box), columns: { diskState: true, diskPartners: true, diskSeenAt: true, status: true, role: true, secured: true, createdAt: true } });
      return [row?.diskState, row?.diskPartners, diskPairing(row), diskLockedUnpaired(row)];
    };
    // A box that does not say: treated as paired, as before.
    assert.deepEqual(await said({}), ["unlocked", null, false, false]);
    // A new box: open, and no other box can open it yet.
    assert.deepEqual(await said({ partners: 0 }), ["unlocked", 0, true, false]);
    // Restarted in that state: locked, and the console still knows it was never paired.
    assert.deepEqual(await said({ locked: true, partners: 0 }), ["locked", 0, false, true]);
    assert.deepEqual(await said({ locked: true }), ["locked", 0, false, true]);
    // Opened with the recovery key and then paired.
    assert.deepEqual(await said({ partners: 1 }), ["unlocked", 1, false, false]);
    // A locked report after that says nothing about the count, and what is not a count is not kept.
    assert.deepEqual(await said({ locked: true, partners: 0 }), ["locked", 1, false, false]);
    assert.deepEqual(await said({ partners: "many" }), ["unlocked", 1, false, false]);
    await db.delete(vm).where(eq(vm.id, box));
  });

  await db.delete(vm).where(eq(vm.organizationId, ORG));
  await deleteThrowawayOrg(ORG);
  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  process.exit(fails ? 1 : 0);
}

void main();
