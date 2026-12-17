/**
 * DB-backed test for the activity ingest route (WS13 phase 1).
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mitm)/lib/activity.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { agentActivity } from "@/lib/db/schema/activity";
import { and, eq, like } from "drizzle-orm";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as activityPOST } from "@/app/(vm)/api/vm-agent/activity/route";
import { runListActivity } from "@/app/(activity)/lib/activity.rpc";
import { deriveNetworkRow } from "@/app/(activity)/lib/derive";
import { pruneAgentActivity } from "@/app/(activity)/lib/retention.server";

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

const mitmKeys = generateEd25519Keypair();
const mitmId = cuid();
const ocKeys = generateEd25519Keypair();
const ocId = cuid();
const tag = cuid().slice(0, 8);

function req(url: string, body?: unknown, token?: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://x${url}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}

const rec = (i: number, extra: Record<string, unknown> = {}) => ({
  flow_id: `${tag}-${i}`,
  ts: Date.now() / 1000,
  tenant: ORG,
  vm_id: ocId,
  host: "api.example.com",
  method: "GET",
  path: "/v1/things",
  effect: "allow",
  rule: "default-allow",
  status: 200,
  duration_ms: 12,
  bytes_in: 100,
  bytes_out: 0,
  swapped: ["__TOKEN"],
  ...extra,
});

async function main() {
  ORG = await createThrowawayOrg("activity");
  console.log(`== setup: mitm + openclaw rows under ${ORG} ==`);
  await db.insert(vm).values([
    { id: mitmId, organizationId: ORG, name: `mitm-act-${tag}`, provider: "hetzner", status: "running", role: "mitm", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", vmPublicKey: mitmKeys.publicKey },
    { id: ocId, organizationId: ORG, name: `act-bot-${tag}`, provider: "hetzner", status: "running", role: "openclaw", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", vmPublicKey: ocKeys.publicKey },
  ]);
  const mitmToken = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  const ocToken = await signJwt({ vmId: ocId }, ocKeys.privateKey);

  await check("401 without a token", async () => {
    const res = await activityPOST(req("/api/vm-agent/activity", { records: [rec(1)] }));
    assert.equal(res.status, 401);
  });

  await check("403 for an OpenClaw box", async () => {
    const res = await activityPOST(req("/api/vm-agent/activity", { records: [rec(1)] }, ocToken));
    assert.equal(res.status, 403);
  });

  await check("accepts a batch and maps effects to statuses", async () => {
    const batch = [
      rec(1),
      rec(2, { effect: "block", status: 403, rule: "no-example", path: "/blocked?secret=x" }),
      rec(3, { effect: "require_permission", status: 451, permission_id: "abc" }),
      rec(4, { effect: "drop", method: undefined, path: undefined, port: 25, status: undefined }),
      rec(5, { effect: "tunnel" }),
      rec(6, { vm_id: null, error: "connection refused", status: undefined, extra_field: "dropped" }),
      // Telegram carries the bot token in the path; the row must never hold it (the proxy redacts
      // too, this is the control plane's own guarantee).
      rec(9, { host: "api.telegram.org", path: "/bot8268398724:AAGm2oFkPkUaOEH02_BQ7o1FNR36ZSBEygs/getUpdates" }),
    ];
    const res = await activityPOST(req("/api/vm-agent/activity", { records: batch }, mitmToken));
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.deepEqual(body, { accepted: 7, duplicates: 0 });
    const rows = await db.query.agentActivity.findMany({
      where: and(eq(agentActivity.organizationId, ORG), like(agentActivity.dedupeKey, `egress:${tag}-%`)),
    });
    const byKey = Object.fromEntries(rows.map((r) => [r.dedupeKey.split("-").pop(), r]));
    assert.equal(byKey["1"].status, "allowed");
    assert.equal(byKey["1"].summary, "GET api.example.com/v1/things");
    assert.equal(byKey["9"].summary, "GET api.telegram.org/bot<redacted>/getUpdates");
    assert.equal((byKey["9"].detail as { path: string }).path, "/bot<redacted>/getUpdates");
    assert.ok(!JSON.stringify(byKey["9"]).includes("AAGm2oFk"));
    assert.equal(byKey["1"].vmId, ocId);
    assert.equal(byKey["2"].status, "blocked");
    assert.equal((byKey["2"].detail as { rule: string }).rule, "no-example");
    assert.equal(byKey["3"].status, "asked");
    assert.equal(byKey["4"].status, "blocked");
    assert.equal(byKey["4"].summary, "api.example.com:25");
    assert.equal(byKey["5"].status, "allowed");
    assert.equal((byKey["5"].detail as { tunnel: boolean }).tunnel, true);
    assert.equal(byKey["6"].vmId, null);
    assert.equal((byKey["6"].detail as { error: string }).error, "connection refused");
    assert.equal((byKey["6"].detail as { extra_field?: string }).extra_field, undefined);
    assert.equal((byKey["1"].detail as { proxyVmId: string }).proxyVmId, mitmId);
  });

  await check("a residential flow that failed is not shown as allowed", async () => {
    // The exit is fail-closed: a record with an error is a request that never left. Showing it
    // green put a tick on something that did not happen, with the reason readable only in the
    // message. The flow that WORKED is still green, and still says where it went.
    const batch = [
      rec(20, { effect: "residential", exit: "residential", exit_country: "DE", status: undefined, method: undefined, path: undefined }),
      rec(21, {
        effect: "residential", exit: "residential", exit_country: "DE", status: undefined, method: undefined, path: undefined,
        error: "residential exit unreachable: nobody in DE answered",
      }),
      // An ordinary allow whose far end failed is NOT the firewall blocking anything.
      rec(22, { effect: "allow", error: "connection reset by peer" }),
    ];
    const res = await activityPOST(req("/api/vm-agent/activity", { records: batch }, mitmToken));
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    const rows = await db.query.agentActivity.findMany({
      where: and(eq(agentActivity.organizationId, ORG), like(agentActivity.dedupeKey, `egress:${tag}-%`)),
    });
    const byKey = Object.fromEntries(rows.map((r) => [r.dedupeKey.split("-").pop(), r]));
    assert.equal(byKey["20"].status, "allowed", "a residential flow that worked stopped being green");
    assert.equal((byKey["20"].detail as { exit: string }).exit, "residential");
    assert.equal((byKey["20"].detail as { exitCountry: string }).exitCountry, "DE");
    assert.equal(byKey["21"].status, "blocked", "a residential flow that failed closed still reads as allowed");
    assert.equal(byKey["22"].status, "allowed", "an ordinary allow with a downstream error turned red");

    // And the line a person reads carries both facts: which exit, and why it did not work.
    const line = deriveNetworkRow({
      id: byKey["21"].id, status: byKey["21"].status, summary: byKey["21"].summary,
      detail: byKey["21"].detail as Record<string, unknown>, occurredAt: byKey["21"].occurredAt, vmName: null,
    });
    assert.equal(line.verdict, "block");
    // The proxy words its own failures "residential exit unreachable: ...", so the label is not
    // repeated in front of them.
    assert.match(line.message, /\(residential exit unreachable: nobody in DE answered\)/, line.message);
    assert.ok(!line.message.includes("residential exit: residential exit"), line.message);

    // A reason that does NOT name the exit gets the label, and the label carries the country.
    const other = deriveNetworkRow({
      id: "x", status: "blocked", summary: "shop.example:443",
      detail: { host: "shop.example", exit: "residential", exitCountry: "DE", tunnel: true, error: "this month's residential data cap is used up" },
      occurredAt: new Date(), vmName: null,
    });
    assert.match(other.message, /\(residential exit, Germany \(DE\): this month's residential data cap is used up\)/, other.message);
  });

  await check("a repeated batch is fully deduplicated", async () => {
    const res = await activityPOST(req("/api/vm-agent/activity", { records: [rec(1), rec(2), rec(7)] }, mitmToken));
    assert.deepEqual(await res.json(), { accepted: 1, duplicates: 2 });
  });

  await check("a batch that repeats a flow_id inserts it once", async () => {
    const res = await activityPOST(req("/api/vm-agent/activity", { records: [rec(8), rec(8)] }, mitmToken));
    assert.deepEqual(await res.json(), { accepted: 1, duplicates: 1 });
  });

  await check("occurredAt is clamped into the retention window", async () => {
    const old = rec(9, { ts: 1 });
    const future = rec(10, { ts: Date.now() / 1000 + 3600 });
    const res = await activityPOST(req("/api/vm-agent/activity", { records: [old, future] }, mitmToken));
    assert.equal(res.status, 200);
    const rows = await db.query.agentActivity.findMany({
      where: and(eq(agentActivity.organizationId, ORG), like(agentActivity.dedupeKey, `egress:${tag}-%`)),
    });
    const r9 = rows.find((r) => r.dedupeKey.endsWith("-9"))!;
    const r10 = rows.find((r) => r.dedupeKey.endsWith("-10"))!;
    assert.ok(Date.now() - r9.occurredAt.getTime() < 31 * 24 * 3600 * 1000);
    assert.ok(r10.occurredAt.getTime() - Date.now() < 6 * 60 * 1000);
  });

  await check("takes every record shape the 1.3.1 firewall writes", async () => {
    // Shapes copied from the firewall: the proxy's `allow_record` (rust/bins/cc-proxy/src/log/record.rs) and the login
    // tripwire, rust/bins/mitm-agent/src/integrations/logins/mod.rs `record()`, phone-stream.ts, teamchat-gate.ts.
    // A ChatGPT sign-in's placeholder is a JWT-shaped string of ~150 characters and an Anthropic
    // setup token's is over 80; both land in `swapped` on every model call.
    const jwt = `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc-1234567890" }, cc: cuid(), n: "abcdefgh" })).toString("base64url")}.cc`;
    const batch = [
      rec(300, { host: "chatgpt.com", path: "/backend-api/codex/responses", method: "POST", swapped: [jwt] }),
      rec(301, { host: "api.anthropic.com", path: "/v1/messages", method: "POST", swapped: [`sk-ant-oat01-cc-${"x".repeat(86)}`] }),
      rec(302, { host: "github.com", path: "/session", method: "POST", swapped: [], login: "GitHub ops" }),
      rec(303, { host: "evil.example", path: "/collect", method: "POST", effect: "block", status: 403, rule: "login_tripwire", login: "GitHub ops", swapped: undefined }),
      { source: "egress", flow_id: `${tag}-304`, ts: Date.now() / 1000, method: "POST", host: "controlclaw-logins", path: "/1password/connect", effect: "allow", status: 200, rule: "1Password connected (Private, Shared, Work)", login: "1Password" },
      { source: "egress", flow_id: `${tag}-305`, ts: Date.now() / 1000, method: "POST", host: "controlclaw-logins", path: "/type", vm_id: ocId, effect: "block", status: 200, rule: "login GitHub ops: not typed (the browser did not answer)", login: "GitHub ops" },
      // A rule with no name is logged under its match_domain, which may be a long host name.
      rec(306, { rule: `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.example.com` }),
      rec(307, { swapped: Array.from({ length: 25 }, (_, i) => `__cc_telegram_bot_${i}`) }),
    ];
    const res = await activityPOST(req("/api/vm-agent/activity", { records: batch }, mitmToken));
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.accepted, batch.length, JSON.stringify(body));
    const rows = await db.query.agentActivity.findMany({
      where: and(eq(agentActivity.organizationId, ORG), like(agentActivity.dedupeKey, `egress:${tag}-30%`)),
    });
    const byKey = Object.fromEntries(rows.map((r) => [r.dedupeKey.split("-").pop(), r]));
    const swapped = (k: string) => (byKey[k].detail as { swapped: string[] }).swapped;
    assert.ok(swapped("300")[0].length <= 64, "a long placeholder was stored whole");
    assert.equal(swapped("307").length, 20);
    assert.equal((byKey["303"].detail as { login: string }).login, "GitHub ops");
    assert.equal(byKey["303"].status, "blocked");
    assert.ok((byKey["306"].detail as { rule: string }).rule.length <= 200);
  });

  await check("one bad record is skipped, not the batch", async () => {
    const batch = [rec(310), { ...rec(311), effect: "nuke" }, { ...rec(312), flow_id: "" }, rec(313)];
    const res = await activityPOST(req("/api/vm-agent/activity", { records: batch }, mitmToken));
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.accepted, 2);
    assert.equal(body.skipped, 2);
    assert.equal(body.issue.path, "records[1].effect");
    assert.ok(!JSON.stringify(body).includes("nuke"), "the response echoed a value");
  });

  await check("rejects malformed and oversized batches", async () => {
    let res = await activityPOST(req("/api/vm-agent/activity", { records: [] }, mitmToken));
    assert.equal(res.status, 400);
    res = await activityPOST(req("/api/vm-agent/activity", { records: [{ ...rec(11), effect: "nuke" }] }, mitmToken));
    assert.equal(res.status, 400);
    res = await activityPOST(req("/api/vm-agent/activity", "{bad", mitmToken));
    assert.equal(res.status, 400);
    res = await activityPOST(req("/api/vm-agent/activity", { records: Array.from({ length: 501 }, (_, i) => rec(100 + i)) }, mitmToken));
    assert.equal(res.status, 400);
    res = await activityPOST(req("/api/vm-agent/activity", { records: [rec(12)] }, mitmToken, { "content-length": "9999999" }));
    assert.equal(res.status, 413);
  });

  await check("Activity page lists network rows for the org, scoped and searchable", async () => {
    const out = await runListActivity(ORG, { source: "network", verdict: "block", q: "no-example", limit: 25, offset: 0 }, "owner");
    assert.ok(out.rows.some((r) => r.rule === "no-example" && r.verdict === "block" && r.agent === `act-bot-${tag}`));
    const other = await runListActivity("some-other-org", { source: "network", verdict: "all", q: "", limit: 25, offset: 0 }, "owner");
    assert.equal(other.total, 0);
  });

  await check("retention prunes rows past the window and keeps recent ones", async () => {
    const day = 24 * 3600 * 1000;
    await db.insert(agentActivity).values([
      { id: cuid(), organizationId: ORG, vmId: ocId, source: "egress", status: "allowed", occurredAt: new Date(Date.now() - 40 * day), summary: "old", detail: {}, dedupeKey: `egress:${tag}-old` },
      { id: cuid(), organizationId: ORG, vmId: ocId, source: "egress", status: "allowed", occurredAt: new Date(Date.now() - 2 * day), summary: "recent", detail: {}, dedupeKey: `egress:${tag}-recent` },
    ]);
    const r = await pruneAgentActivity();
    assert.ok(r.deleted >= 1);
    const left = await db.query.agentActivity.findMany({
      where: and(eq(agentActivity.organizationId, ORG), like(agentActivity.dedupeKey, `egress:${tag}-%`)),
    });
    assert.ok(!left.some((x) => x.dedupeKey.endsWith("-old")));
    assert.ok(left.some((x) => x.dedupeKey.endsWith("-recent")));
  });

  console.log("== teardown ==");
  await db.delete(agentActivity).where(and(eq(agentActivity.organizationId, ORG), like(agentActivity.dedupeKey, `egress:${tag}-%`)));
  await db.delete(vm).where(eq(vm.id, mitmId));
  await db.delete(vm).where(eq(vm.id, ocId));
  console.log(fails ? `💥 ${fails} failed` : "🎉 activity ingest tests passed");
  await deleteThrowawayOrg(ORG);
  process.exit(fails);
}

void main();
