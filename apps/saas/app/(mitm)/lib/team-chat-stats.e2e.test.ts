import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { teamChat } from "@/lib/db/schema/mitm";
import { teamChatChannel, teamChatPair, teamChatStat } from "@/lib/db/schema/team-chat-stats";
import { vm } from "@/lib/db/schema/vm";
import { pruneTeamChatStats, writeTeamChatStats } from "./team-chat-stats.sink";
import { getTeamChatOverview } from "./team-chat-stats.server";
import type { TeamChatStatsRecord } from "./team-chat-stats.schema";

/** Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mitm)/lib/team-chat-stats.e2e.test.ts" */

let org = "";

const ch = (id: string, name: string, n: Partial<TeamChatStatsRecord["channels"][number]> = {}) => ({
  id,
  name,
  people_msgs: 0,
  agent_msgs: 0,
  files: 0,
  mentions: 0,
  answered: 0,
  reply_ms_median: null,
  reply_n: 0,
  ...n,
});

async function main() {
  org = await createThrowawayOrg("tc-stats");
  const tag = cuid().slice(0, 6);
  const ada = cuid();
  const bob = cuid();
  await db.insert(vm).values([
    { id: ada, organizationId: org, name: `ada-${tag}`, provider: "hetzner", status: "running", role: "openclaw", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" },
    { id: bob, organizationId: org, name: `bob-${tag}`, provider: "hetzner", status: "running", role: "openclaw", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" },
  ]);
  await db.insert(teamChat).values({ organizationId: org, desired: true, state: "running", statsSupported: true });

  const now = new Date("2026-10-23T14:30:00Z");
  const records: TeamChatStatsRecord[] = [
    {
      source: "teamchat_stats",
      interval_start: "2026-10-23T14:00:00.000Z",
      channels: [ch("c1", "general", { people_msgs: 4, agent_msgs: 3, files: 1, mentions: 4, answered: 2, reply_ms_median: 4000, reply_n: 2 })],
      pairs: [
        { from_vm_id: ada, to_vm_id: bob, channel_id: "c1", count: 1 },
        // An agent deleted since: kept in the table, left out of the view.
        { from_vm_id: "gone", to_vm_id: bob, channel_id: "c1", count: 5 },
      ],
    },
    {
      source: "teamchat_stats",
      interval_start: "2026-10-23T14:05:00.000Z",
      channels: [ch("c2", "sales", { people_msgs: 1, mentions: 1, answered: 1, reply_ms_median: 10_000, reply_n: 1 })],
      pairs: [{ from_vm_id: ada, to_vm_id: bob, channel_id: "c2", count: 3 }],
      channel_list: [
        { id: "c1", name: "general", members: 3, archived: false, last_message_at: "2026-10-23T14:04:00.000Z" },
        { id: "c2", name: "sales", members: 3, archived: false, last_message_at: "2026-10-23T14:06:00.000Z" },
      ],
      people: 2,
    },
    // Yesterday, before the same time: the change badge's base.
    { source: "teamchat_stats", interval_start: "2026-10-22T10:00:00.000Z", channels: [ch("c1", "general", { people_msgs: 5 })], pairs: [] },
  ];
  await writeTeamChatStats(records, org, now);
  // The firewall sends the same batch again: nothing doubles.
  await writeTeamChatStats(records, org, now);
  assert.equal((await db.select().from(teamChatStat).where(eq(teamChatStat.organizationId, org))).length, 3);
  assert.equal((await db.select().from(teamChatPair).where(eq(teamChatPair.organizationId, org))).length, 3);

  // A late, older list does not overwrite the newer one or delete what it does not name.
  await writeTeamChatStats(
    [{ source: "teamchat_stats", interval_start: "2026-10-23T13:00:00.000Z", channels: [], pairs: [], channel_list: [{ id: "c1", name: "old-name", members: 1, archived: false, last_message_at: null }], people: 9 }],
    org,
    now,
  );
  const channels = await db.select().from(teamChatChannel).where(eq(teamChatChannel.organizationId, org));
  assert.deepEqual(channels.map((c) => c.name).sort(), ["general", "sales"]);

  const v = await getTeamChatOverview(org, { now });
  assert.equal(v.counting, true);
  assert.equal(v.reported, true);
  assert.equal(v.messages.today, 8);
  assert.equal(v.messages.yesterday, 5);
  assert.equal(v.files.today, 1);
  assert.equal(v.mentions.today, 5);
  assert.equal(v.mentions.answered, 3);
  // (4000 × 2 + 10000 × 1) / 3
  assert.equal(v.replyMs.today, 6000);
  assert.equal(v.messages.hourly.at(-1), 8);
  assert.equal(v.messages.hourly.length, 24);
  assert.equal(v.pairs.length, 1);
  assert.equal(v.pairs[0]!.count, 4);
  assert.equal(v.pairs[0]!.channel, "sales");
  assert.equal(v.channels[0]!.name, "sales");
  assert.equal(v.channels.find((c) => c.id === "c1")!.messagesWeek, 12);

  // A newer list without a channel deletes it.
  await writeTeamChatStats(
    [{ source: "teamchat_stats", interval_start: "2026-10-23T14:10:00.000Z", channels: [], pairs: [], channel_list: [{ id: "c1", name: "general", members: 3, archived: true, last_message_at: null }], people: 2 }],
    org,
    now,
  );
  const after = await db.select().from(teamChatChannel).where(eq(teamChatChannel.organizationId, org));
  assert.deepEqual(after.map((c) => [c.channelId, c.archived]), [["c1", true]]);

  // Nightly prune: 90 days.
  const pruned = await pruneTeamChatStats(new Date("2027-01-21T00:00:00Z"));
  assert.ok(pruned.stats >= 1);
  const left = await db.select().from(teamChatStat).where(and(eq(teamChatStat.organizationId, org)));
  assert.deepEqual(left.map((r) => r.intervalStart.toISOString()).sort(), ["2026-10-23T14:00:00.000Z", "2026-10-23T14:05:00.000Z"]);

  console.log("team-chat-stats e2e: ok");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (org) await deleteThrowawayOrg(org);
    await pool.end();
  });
