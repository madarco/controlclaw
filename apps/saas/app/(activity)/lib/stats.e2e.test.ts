import assert from "node:assert/strict";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { agentActivity } from "@/lib/db/schema/activity";
import { egressCounts } from "./stats.server";
import { changePct } from "./stats";

/** Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(activity)/lib/stats.e2e.test.ts" */

let org = "";
let other = "";

async function main() {
  org = await createThrowawayOrg("stats");
  other = await createThrowawayOrg("stats-other");
  const now = new Date("2026-10-23T14:30:00Z");
  const at = (iso: string) => new Date(iso);
  const row = (organizationId: string, vmId: string | null, status: string, occurredAt: Date, source = "egress") => ({
    id: cuid(),
    organizationId,
    vmId,
    source,
    status,
    occurredAt,
    summary: "GET example.com",
    detail: {},
    dedupeKey: `${source}:${cuid()}`,
  });
  await db.insert(agentActivity).values([
    // Today: three allowed (two on a1), one blocked, one asked.
    row(org, "a1", "allowed", at("2026-10-23T00:00:00Z")),
    row(org, "a1", "allowed", at("2026-10-23T14:10:00Z")),
    row(org, "a2", "allowed", at("2026-10-23T09:05:00Z")),
    row(org, "a1", "blocked", at("2026-10-23T14:29:59Z")),
    row(org, "a2", "asked", at("2026-10-23T03:00:00Z")),
    // Yesterday before 14:30: two; after it: one, which the change leaves out.
    row(org, "a1", "allowed", at("2026-10-22T08:00:00Z")),
    row(org, "a2", "blocked", at("2026-10-22T14:29:00Z")),
    row(org, "a1", "allowed", at("2026-10-22T20:00:00Z")),
    // Not counted: the day before yesterday, after `now`, another source, another organization.
    row(org, "a1", "allowed", at("2026-10-21T23:59:59Z")),
    row(org, "a1", "allowed", at("2026-10-23T14:30:00Z")),
    row(org, "a1", "succeeded", at("2026-10-23T10:00:00Z"), "agent_run"),
    row(other, "a1", "allowed", at("2026-10-23T10:00:00Z")),
  ]);

  const all = await egressCounts({ organizationId: org, now });
  assert.deepEqual(all.today, { allowed: 3, blocked: 1, asked: 1, total: 5 });
  assert.deepEqual(all.yesterday, { allowed: 1, blocked: 1, asked: 0, total: 2 });
  assert.equal(changePct(all.today.total, all.yesterday.total), 150);
  console.log("  ✅ today and yesterday-to-the-same-time, by status, for the organization");

  // The 24 hours run from 15:00 yesterday to the hour now is in; yesterday 20:00 is inside them.
  assert.equal(all.hourly.length, 24);
  assert.equal(all.hourly[0]!.hour, "2026-10-22T15:00:00.000Z");
  assert.equal(all.hourly[23]!.hour, "2026-10-23T14:00:00.000Z");
  const byHour = Object.fromEntries(all.hourly.filter((h) => h.total > 0).map((h) => [h.hour.slice(11, 13), h.total]));
  assert.deepEqual(byHour, { "20": 1, "00": 1, "03": 1, "09": 1, "14": 2 });
  assert.equal(all.hourly[23]!.blocked, 1);
  console.log("  ✅ the hourly buckets for the sparkline");

  const a1 = await egressCounts({ organizationId: org, vmId: "a1", now });
  assert.deepEqual(a1.today, { allowed: 2, blocked: 1, asked: 0, total: 3 });
  assert.deepEqual(a1.yesterday, { allowed: 1, blocked: 0, asked: 0, total: 1 });
  console.log("  ✅ one agent");

  // Kolkata (+5:30): today began at 18:30 UTC yesterday, and the hours start at :30 UTC.
  const ist = await egressCounts({ organizationId: org, now, timeZone: "Asia/Kolkata" });
  assert.deepEqual(ist.today, { allowed: 4, blocked: 1, asked: 1, total: 6 });
  assert.deepEqual(ist.yesterday, { allowed: 2, blocked: 1, asked: 0, total: 3 });
  assert.equal(ist.hourly[23]!.hour, "2026-10-23T14:30:00.000Z");
  assert.equal(ist.hourly[22]!.total, 2);
  console.log("  ✅ another time zone: its midnight and its hours");

  const empty = await egressCounts({ organizationId: org, vmId: "nobody", now });
  assert.equal(empty.today.total, 0);
  assert.equal(empty.yesterday.total, 0);
  assert.equal(changePct(empty.today.total, empty.yesterday.total), null);
  assert.ok(empty.hourly.every((h) => h.total === 0));
  console.log("  ✅ an agent with no traffic: zeros, a flat line, no change");
}

main()
  .then(() => console.log("stats e2e: ok"))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (org) await deleteThrowawayOrg(org);
    if (other) await deleteThrowawayOrg(other);
    await pool.end();
  });
