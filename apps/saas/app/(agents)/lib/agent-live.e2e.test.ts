import assert from "node:assert/strict";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { agentActivity, egressHourly } from "@/lib/db/schema/activity";
import { loadAgentLive } from "./agent-live.server";

/** Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(agents)/lib/agent-live.e2e.test.ts" */

let org = "";
let other = "";

const NOW = new Date("2026-10-23T14:30:00Z");

async function main() {
  org = await createThrowawayOrg("agent-live");
  other = await createThrowawayOrg("agent-live-other");
  const row = (vmId: string, source: string, status: string, occurredAt: string, detail: Record<string, unknown>) => ({
    id: cuid(),
    organizationId: org,
    vmId,
    source,
    status,
    occurredAt: new Date(occurredAt),
    summary: "x",
    detail,
    dedupeKey: `${source}:${cuid()}`,
  });
  await db.insert(agentActivity).values([
    // a1: a browser call and a request to Skyscanner 30 s later; a Telegram long-poll after both.
    row("a1", "tool_action", "succeeded", "2026-10-23T14:00:00Z", { toolName: "browser" }),
    row("a1", "tool_action", "succeeded", "2026-10-23T14:00:01Z", { toolName: "tool_call" }),
    row("a1", "tool_action", "succeeded", "2026-10-23T14:00:02Z", { toolName: "dispatch_action" }),
    row("a1", "egress", "allowed", "2026-10-23T14:00:30Z", { host: "www.skyscanner.net", method: "GET", durationMs: 420 }),
    row("a1", "egress", "allowed", "2026-10-23T14:20:00Z", { host: "api.telegram.org", method: "POST", durationMs: 30_000 }),
    // a2: only requests; the newest is blocked.
    row("a2", "egress", "allowed", "2026-10-23T10:00:00Z", { host: "gmail.googleapis.com", method: "GET", durationMs: 80 }),
    row("a2", "egress", "blocked", "2026-10-23T11:00:00Z", { host: "pastebin.com", method: "POST", durationMs: 3 }),
  ]);

  const hour = (iso: string) => new Date(iso);
  await db.insert(egressHourly).values([
    { organizationId: org, vmId: "a1", hour: hour("2026-10-23T13:00:00Z"), status: "allowed", count: 5 },
    { organizationId: org, vmId: "a1", hour: hour("2026-10-23T14:00:00Z"), status: "blocked", count: 2 },
    { organizationId: org, vmId: "a2", hour: hour("2026-10-22T09:00:00Z"), status: "allowed", count: 4 },
    { organizationId: org, vmId: "a2", hour: hour("2026-10-23T09:00:00Z"), status: "allowed", count: 3 },
    // The firewall's own traffic: the organization's, no agent's.
    { organizationId: org, vmId: "", hour: hour("2026-10-23T10:00:00Z"), status: "allowed", count: 1 },
    { organizationId: other, vmId: "a1", hour: hour("2026-10-23T14:00:00Z"), status: "allowed", count: 99 },
  ]);
  {
    const live = await loadAgentLive({ organizationId: org, vmIds: ["a1", "a2", "a3"], memberRole: "owner", now: NOW });
    assert.deepEqual(live.org.today, { allowed: 9, blocked: 2, asked: 0, total: 11 });
    assert.deepEqual(live.org.yesterday, { allowed: 4, blocked: 0, asked: 0, total: 4 });
    assert.equal(live.byVm.get("a1")!.traffic!.requestsToday, 7);
    assert.equal(live.byVm.get("a1")!.traffic!.blockedToday, 2);
    assert.equal(live.byVm.get("a1")!.traffic!.requests[23], 2);
    // An agent with no rows: a flat line, not a missing one.
    assert.equal(live.byVm.get("a3")!.traffic!.requestsToday, 0);
    console.log("  ✅ the rollup: the organization's cards and each agent's line, this organization only");
  }

  const live = await loadAgentLive({ organizationId: org, vmIds: ["a1", "a2", "a3"], memberRole: "owner", now: NOW });
  assert.deepEqual(live.byVm.get("a1")!.lastAction, {
    source: "tool_action",
    status: "succeeded",
    what: "browser",
    host: "www.skyscanner.net",
    at: "2026-10-23T14:00:30.000Z",
  });
  console.log("  ✅ last action: the tool with the host it reached; no tool_call wrapper, no long-poll");
  assert.deepEqual(live.byVm.get("a2")!.lastAction, { source: "egress", status: "blocked", what: "POST", host: "pastebin.com", at: "2026-10-23T11:00:00.000Z" });
  assert.equal(live.byVm.get("a3")!.lastAction, null);
  console.log("  ✅ last action: a request alone, and nothing for an agent that did nothing");
}

main()
  .then(() => console.log("agent-live e2e: ok"))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (org) await deleteThrowawayOrg(org);
    if (other) await deleteThrowawayOrg(other);
    await pool.end();
  });
