/**
 * DB-backed test for Security → Devices (docs/plans/browser-enrollment.md, PR 3): the firewall's
 * heartbeat lands in `vm.access`, the page reads it with today's member names, and Remove / Sign out
 * all queue the firewall's commands.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(browsers)/lib/browsers.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, user } from "@/lib/db/schema/auth";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { event } from "@/lib/db/schema/events";
import { recordFirewallHeartbeat } from "@/app/(mitm)/lib/firewall.rpc";
import { firewallHeartbeatSchema } from "@/app/(mitm)/lib/firewall.schema";
import { runGetBrowsers, runRevokeBrowser, runSignOutAllBrowsers } from "./browsers.server";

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

const now = new Date();
const iso = (msAgo: number) => new Date(now.getTime() - msAgo).toISOString();

async function main() {
  const ORG = await createThrowawayOrg("browsers");
  const owner = { id: `u-${cuid()}`, name: "Marco", email: `m-${cuid()}@example.test` };
  const gone = `u-gone-${cuid()}`;
  await db.insert(user).values({ ...owner, emailVerified: true, createdAt: now, updatedAt: now });
  await db.insert(member).values({ id: cuid(), organizationId: ORG, userId: owner.id, role: "owner", createdAt: now });
  const fwId = cuid();
  await db.insert(vm).values({
    id: fwId, organizationId: ORG, name: `mitm-${cuid().slice(0, 6)}`, provider: "hetzner", status: "running",
    role: "mitm", secured: true, ramGb: 4, zone: "eu", serverType: "cx23",
  });
  const agentId = cuid();
  await db.insert(vm).values({
    id: agentId, organizationId: ORG, name: `old-${cuid().slice(0, 6)}`, provider: "hetzner", status: "running",
    role: "openclaw", secured: true, ramGb: 4, zone: "eu", serverType: "cx23",
  });
  const actor = { userId: owner.id, memberRole: "owner" };
  const fw = () => db.query.vm.findFirst({ where: eq(vm.id, fwId) }).then((r) => r!);

  await check("a firewall that has never reported browsers reads as needing an update", async () => {
    const v = await runGetBrowsers(ORG, actor, now);
    assert.equal(v.state, "not-supported");
  });

  await check("a member cannot read or change the list", async () => {
    await assert.rejects(() => runGetBrowsers(ORG, { userId: owner.id, memberRole: "member" }));
    await assert.rejects(() => runRevokeBrowser(ORG, { userId: owner.id, memberRole: "member" }, "dev_x"));
  });

  const beat = firewallHeartbeatSchema.parse({
    proxy: "active",
    features: ["open_v1", "kill_switch"],
    access: {
      origin: "https://fw.example",
      freeWindow: false,
      pending: null,
      deviceCount: 2,
      devices: [
        { deviceId: "dev_marco", userId: owner.id, email: owner.email, label: "Safari on Mac", via: "code", createdAt: iso(86_400_000), lastUsedAt: iso(60_000), listed: false },
        { deviceId: "dev_gone", userId: gone, email: "left@example.test", label: "Chrome on Windows", via: "tofu", createdAt: iso(172_800_000), lastUsedAt: iso(3_600_000), listed: true },
      ],
    },
  });

  await check("the heartbeat's access section lands on the firewall row, with open from the features", async () => {
    await recordFirewallHeartbeat(await fw(), beat, now);
    const row = await fw();
    assert.equal(row.access?.open, true);
    assert.equal(row.access?.devices.length, 2);
  });

  await check("a malformed access section does not fail the beat, and leaves the column alone", async () => {
    const bad = firewallHeartbeatSchema.parse({ proxy: "active", access: { devices: "nope" } });
    assert.equal(bad.access, undefined);
    await recordFirewallHeartbeat(await fw(), bad, now);
    assert.equal((await fw()).access?.devices.length, 2);
  });

  await check("a firewall that stops reporting open_v1 and its section is no longer taking Opens", async () => {
    await recordFirewallHeartbeat(await fw(), firewallHeartbeatSchema.parse({ proxy: "active", features: ["kill_switch"] }), now);
    assert.equal((await fw()).access?.open, false);
    assert.equal((await fw()).access?.devices.length, 2, "the last list is kept");
    await recordFirewallHeartbeat(await fw(), firewallHeartbeatSchema.parse({ proxy: "active" }), now);
    assert.equal((await fw()).access?.open, false, "a beat with no features says nothing");
    await recordFirewallHeartbeat(await fw(), beat, now);
    assert.equal((await fw()).access?.open, true, "and it comes back with the next full beat");
  });

  await check("the list names today's members, marks a former one, and says which is yours", async () => {
    const v = await runGetBrowsers(ORG, actor, now);
    assert.equal(v.state, "ok");
    assert.equal(v.firewallAnswering, true);
    const mine = v.browsers.find((b) => b.deviceId === "dev_marco")!;
    assert.equal(mine.memberName, "Marco");
    assert.equal(mine.isYou, true);
    const other = v.browsers.find((b) => b.deviceId === "dev_gone")!;
    assert.equal(other.memberName, null);
    assert.equal(other.via, "tofu");
    assert.deepEqual(v.agentsWithoutChecks.length, 1, "the agent that has not said open_v1");
  });

  await check("Remove queues access.revoke for that browser, shows it as removing, and records it", async () => {
    await runRevokeBrowser(ORG, actor, "dev_gone");
    const cmd = await db.query.firewallCommand.findFirst({ where: and(eq(firewallCommand.mitmVmId, fwId), eq(firewallCommand.action, "access.revoke")) });
    assert.deepEqual(cmd?.payload, { deviceIds: ["dev_gone"] });
    const v = await runGetBrowsers(ORG, actor, now);
    assert.equal(v.browsers.find((b) => b.deviceId === "dev_gone")!.removing, true);
    assert.equal(v.browsers.find((b) => b.deviceId === "dev_marco")!.removing, false);
    const ev = await db.query.event.findFirst({ where: and(eq(event.organizationId, ORG), eq(event.type, "access.browser.revoke")) });
    assert.equal((ev?.payload as { label?: string } | undefined)?.label, "Chrome on Windows");
  });

  await check("Sign out all queues access.revoke_all, and every row says so", async () => {
    await runSignOutAllBrowsers(ORG, actor);
    const cmd = await db.query.firewallCommand.findFirst({ where: and(eq(firewallCommand.mitmVmId, fwId), eq(firewallCommand.action, "access.revoke_all")) });
    assert.ok(cmd);
    const v = await runGetBrowsers(ORG, actor, now);
    assert.equal(v.signingOutAll, true);
    assert.ok(v.browsers.every((b) => b.removing));
  });

  await check("a firewall that stopped reporting is shown as not answering", async () => {
    const v = await runGetBrowsers(ORG, actor, new Date(now.getTime() + 10 * 60_000));
    assert.equal(v.firewallAnswering, false);
  });

  await db.delete(firewallCommand).where(eq(firewallCommand.mitmVmId, fwId));
  await db.delete(vm).where(eq(vm.organizationId, ORG));
  await db.delete(member).where(eq(member.organizationId, ORG));
  await deleteThrowawayOrg(ORG);
  await db.delete(user).where(eq(user.id, owner.id));
  console.log(fails ? `💥 ${fails} failed` : "🎉 browsers tests passed");
  process.exit(fails);
}

void main();
