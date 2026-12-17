/**
 * DB-backed test for the app call rows (docs/plans/connector-inspection.md §6): the gate's record of
 * a call and the runtime's record of its run become one row, whichever comes first; calls that never
 * ran get a row of their own; the agent named must be the organization's.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(integrations)/lib/connector-calls.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { agentActivity } from "@/lib/db/schema/activity";
import { and, eq } from "drizzle-orm";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as activityPOST } from "@/app/(vm)/api/vm-agent/activity/route";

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
const ocId = cuid();
const tag = cuid().slice(0, 8);
const now = () => Date.now() / 1000;

const ship = async (token: string, records: unknown[]) => {
  const res = await activityPOST(new Request("http://x/api/vm-agent/activity", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ records }) }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const call = (extra: Record<string, unknown>) => ({
  source: "connector_call",
  id: cuid(),
  ts: now(),
  vm_id: ocId,
  route: "mcp",
  service: "github",
  connection_id: "conn-gh",
  action_id: "github.create_issue",
  operation: "write",
  method: null,
  path: null,
  decision: "allowed",
  by: "default",
  rule: null,
  run_id: null,
  ok: null,
  http_status: 200,
  duration_ms: 40,
  error_code: null,
  ...extra,
});
const run = (runId: string, extra: Record<string, unknown> = {}) => ({ source: "connector_run", run_id: runId, ts: now() - 1, vm_id: ocId, service: "github", action_id: "github.create_issue", caller: "mcp", ok: true, duration_ms: 30, error_code: null, ...extra });
const rowsFor = (key: string) => db.query.agentActivity.findMany({ where: and(eq(agentActivity.organizationId, ORG), eq(agentActivity.dedupeKey, key)) });

async function main() {
  ORG = await createThrowawayOrg("connector-calls");
  await db.insert(vm).values([
    { id: mitmId, organizationId: ORG, name: `mitm-cc-${tag}`, provider: "hetzner", status: "running", role: "mitm", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", vmPublicKey: mitmKeys.publicKey },
    { id: ocId, organizationId: ORG, name: `cc-bot-${tag}`, provider: "hetzner", status: "running", role: "openclaw", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", vmPublicKey: generateEd25519Keypair().publicKey },
  ]);
  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);

  await check("the gate's line first, then the run: one row with both", async () => {
    const id = `exe-${tag}-1`;
    assert.equal((await ship(token, [call({ run_id: id, ok: true })])).status, 200);
    assert.equal((await ship(token, [run(id)])).status, 200);
    const rows = await rowsFor(`connector:${id}`);
    assert.equal(rows.length, 1);
    const r = rows[0];
    assert.equal(r.status, "succeeded");
    assert.equal(r.vmId, ocId);
    assert.equal(r.detail.decision, "allowed");
    assert.equal(r.detail.caller, "mcp", "the run's fields");
    assert.equal(r.detail.connectionId, "conn-gh", "the gate's fields");
  });

  await check("the run first, then the gate: still one row, and a result the gate stopped stays blocked", async () => {
    const id = `exe-${tag}-2`;
    await ship(token, [run(id)]);
    await ship(token, [call({ run_id: id, ok: true, decision: "blocked", by: "content_rule", rule: "No salaries", error_code: "result_stopped_by_content_rule" })]);
    const rows = await rowsFor(`connector:${id}`);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "blocked");
    assert.equal(rows[0].detail.rule, "No salaries");
    // The run log ships again (its cursor overlaps): nothing changes back.
    await ship(token, [run(id)]);
    const again = (await rowsFor(`connector:${id}`))[0];
    assert.equal(again.status, "blocked");
    assert.equal(again.detail.errorCode, "result_stopped_by_content_rule", "a run that worked keeps the gate's code");
  });

  await check("both in one batch merge too", async () => {
    const id = `exe-${tag}-3`;
    await ship(token, [run(id, { ok: false, error_code: "provider_error" }), call({ run_id: id, ok: false, error_code: "provider_error" })]);
    const rows = await rowsFor(`connector:${id}`);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "failed");
  });

  await check("a blocked or asked call that never ran has a row of its own", async () => {
    const blocked = call({ decision: "blocked", by: "app_rule", rule: "No deleting", action_id: "github.delete_repo", operation: "destructive", http_status: 403, error_code: "action_blocked" });
    const asked = call({ decision: "asked", by: "app_rule", rule: "Ask before destructive app actions", action_id: "github.delete_repo", http_status: 451 });
    const proxy = call({ route: "proxy", action_id: null, method: "GET", path: "/admin/users", decision: "blocked", by: "app_rule", rule: "No admin" });
    await ship(token, [blocked, asked, proxy]);
    const b = (await rowsFor(`connector-call:${blocked.id}`))[0];
    assert.equal(b.status, "blocked");
    assert.equal(b.summary, "github.delete_repo");
    assert.equal((await rowsFor(`connector-call:${asked.id}`))[0].status, "asked");
    assert.equal((await rowsFor(`connector-call:${proxy.id}`))[0].summary, "GET /admin/users");
  });

  await check("a call that asked and then ran is one row: the ask's row gives way to the run's", async () => {
    const asked = call({ decision: "asked", by: "app_rule", rule: "Ask before destructive app actions", action_id: "github.delete_repo", http_status: 451 });
    await ship(token, [asked]);
    assert.equal((await rowsFor(`connector-call:${asked.id}`)).length, 1);
    const id = `exe-${tag}-4`;
    await ship(token, [call({ run_id: id, ok: true, action_id: "github.delete_repo", by: "app_rule", rule: "Ask before destructive app actions", follows: asked.id }), run(id, { action_id: "github.delete_repo" })]);
    assert.equal((await rowsFor(`connector-call:${asked.id}`)).length, 0);
    const r = (await rowsFor(`connector:${id}`))[0];
    assert.equal(r.status, "succeeded");
    assert.equal(r.detail.after, "asked");
  });

  await check("the run first, then the waiting line it follows: still one row", async () => {
    const askedId = cuid();
    const id = `exe-${tag}-5`;
    await ship(token, [call({ run_id: id, ok: true, action_id: "github.delete_repo", follows: askedId }), run(id, { action_id: "github.delete_repo" })]);
    await ship(token, [call({ id: askedId, decision: "asked", by: "app_rule", rule: "Ask before destructive app actions", action_id: "github.delete_repo", http_status: 451 })]);
    assert.equal((await rowsFor(`connector-call:${askedId}`)).length, 0, "the late waiting line is not written");
    assert.equal((await rowsFor(`connector:${id}`))[0].status, "succeeded");
  });

  await check("the gate's line after the run does not wipe the run's error code or duration", async () => {
    const id = `exe-${tag}-6`;
    await ship(token, [run(id, { ok: false, error_code: "provider_error", duration_ms: 77 })]);
    await ship(token, [call({ run_id: id, ok: false, error_code: null, duration_ms: null })]);
    const r = (await rowsFor(`connector:${id}`))[0];
    assert.equal(r.detail.errorCode, "provider_error");
    assert.equal(r.detail.durationMs, 77);
    assert.equal(r.status, "failed");
  });

  await check("an agent that is not the organization's is not attributed", async () => {
    const c = call({ vm_id: "vm-elsewhere", decision: "blocked" });
    await ship(token, [c]);
    assert.equal((await rowsFor(`connector-call:${c.id}`))[0].vmId, null);
  });

  await check("an agent box may not ship connector calls", async () => {
    const ocKeys = generateEd25519Keypair();
    await db.update(vm).set({ vmPublicKey: ocKeys.publicKey }).where(eq(vm.id, ocId));
    const res = await ship(await signJwt({ vmId: ocId }, ocKeys.privateKey), [call({})]);
    assert.equal(res.status, 403);
  });

  await deleteThrowawayOrg(ORG);
  if (fails) {
    console.error(`${fails} check(s) failed`);
    process.exit(1);
  }
  console.log("all connector call checks passed");
  process.exit(0);
}

void main().catch(async (err) => {
  console.error(err);
  if (ORG) await deleteThrowawayOrg(ORG).catch(() => undefined);
  process.exit(1);
});
