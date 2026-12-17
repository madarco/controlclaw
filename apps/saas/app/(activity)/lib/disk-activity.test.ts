/**
 * What the Activity page does with a disk open (`docs/plans/disk-encryption.md` §8.1).
 *
 * Written because the same mistake had already been made once, for webhooks: rows written to
 * `agent_activity` correctly and then never read, because the Network view selected `source =
 * 'egress'` only. It happened again here, and it matters more, because `docs/security-design.md`
 * says the clone case is an acceptable residual *because the customer sees it happen* — a row no
 * view reads makes that sentence untrue.
 *
 * Run: npx tsx "app/(activity)/lib/disk-activity.test.ts"
 */
import assert from "node:assert/strict";
import { SOURCE_TO_ACTIVITY_SOURCES, VERDICT_TO_ACTIVITY_STATUS } from "./activity.schema";
import { deriveNetworkRow } from "./derive";
import { DISK_FIRST_BOOT_RACE_MS, NOT_A_PARTNER, TANG_NOT_ANSWERING, diskOpenLine, firstBootPartner } from "../../(vm)/lib/disk-open";

let fails = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    console.log(`  ok  ${name}`);
  } catch (e) {
    fails++;
    console.log(`FAIL  ${name} — ${(e as Error).message}`);
  }
};

t("a disk open is readable from the Network view", () => {
  assert.ok(
    SOURCE_TO_ACTIVITY_SOURCES.network.includes("disk_open"),
    "disk_open rows are written by api/vm-agent/disk and would be invisible without this",
  );
});

t("no other view claims them, so they are shown exactly once", () => {
  for (const [view, sources] of Object.entries(SOURCE_TO_ACTIVITY_SOURCES)) {
    if (view === "network") continue;
    assert.ok(!sources.includes("disk_open"), `${view} should not also list disk_open`);
  }
});

// The rows use `allowed` and `blocked`; the Network view maps a verdict filter onto exactly those
// words. A row whose status is not in this map is written, read, and then filtered out of view the
// moment somebody clicks a verdict — which is the same bug wearing a different hat.
t("an open and a refusal each land in a verdict the filter can select", () => {
  assert.equal(VERDICT_TO_ACTIVITY_STATUS.allow, "allowed", "a disk that was opened is an `allow`");
  assert.equal(VERDICT_TO_ACTIVITY_STATUS.block, "blocked", "a refusal is a `block`");
});

// The first-boot race (production, 2026-09-27): a new agent binds to its firewall a minute before
// the firewall's partner list has it, and every new agent does this once.
const AT = new Date("2026-09-27T16:06:44Z");
const own = [
  { id: "fw", name: "mitm-fw", privateIp: "10.0.0.2", createdAt: new Date("2026-09-27T15:58:57Z") },
  { id: "agent", name: "family", privateIp: "10.0.0.3", createdAt: new Date("2026-09-27T15:58:57Z") },
];

t("the org's own new agent turned away as not-a-partner is the first-boot race", () => {
  assert.deepEqual(firstBootPartner({ ip: "10.0.0.3", why: NOT_A_PARTNER }, AT, own, "fw"), { name: "family" });
});

t("an address that is not one of the org's boxes stays a refusal", () => {
  assert.equal(firstBootPartner({ ip: "10.0.0.9", why: NOT_A_PARTNER }, AT, own, "fw"), null);
});

t("an old partner turned away stays a refusal", () => {
  const later = new Date(own[1].createdAt.getTime() + DISK_FIRST_BOOT_RACE_MS + 1);
  assert.equal(firstBootPartner({ ip: "10.0.0.3", why: NOT_A_PARTNER }, later, own, "fw"), null);
});

t("any other reason stays a refusal", () => {
  assert.equal(firstBootPartner({ ip: "10.0.0.3", why: "one disk open per partner per ten minutes" }, AT, own, "fw"), null);
});

// T-97: the gate used to write "Disk opened" before it had forwarded anything, so a box whose own
// tangd was dead told its owner, four times over, that it had opened a disk that never opened. The
// box now says which of the three things happened, and this is where that becomes a sentence.
t("an open reads as an open", () => {
  assert.deepEqual(diskOpenLine({ event: "tang.opened", ip: "10.0.0.3", name: "family" }, null), {
    status: "allowed",
    summary: "Disk opened for family",
  });
});

t("a box that could not reach its own tang says so, instead of blaming the partner", () => {
  const line = diskOpenLine({ event: "tang.refused", ip: "10.0.0.3", name: "family", why: TANG_NOT_ANSWERING }, null);
  assert.equal(line.status, "blocked");
  assert.match(line.summary, /own tang was not answering/);
  assert.doesNotMatch(line.summary, /Refused/, "the owner should not go looking at their partner list for this");
});

t("every other refusal is still a refusal", () => {
  assert.deepEqual(diskOpenLine({ event: "tang.refused", ip: "10.0.0.9", why: "one disk open per partner per ten minutes" }, null), {
    status: "blocked",
    summary: "Refused to open this disk for 10.0.0.9",
  });
});

t("the first-boot race still wins over the reason", () => {
  assert.deepEqual(diskOpenLine({ event: "tang.refused", ip: "10.0.0.3", why: NOT_A_PARTNER }, { name: "family" }), {
    status: "retried",
    summary: "Disk pairing with family waited for it to finish setting up",
  });
});

t("the race row is shown as info, not as a block", () => {
  const row = deriveNetworkRow({ id: "r", status: "retried", summary: "Disk pairing with family waited for it to finish setting up", detail: {}, occurredAt: AT, vmName: "mitm-fw", source: "disk_open" });
  assert.equal(row.verdict, null);
});

if (fails) {
  console.error(`\n${fails} failed`);
  process.exit(1);
}
console.log("\ndisk-activity: all ok");
