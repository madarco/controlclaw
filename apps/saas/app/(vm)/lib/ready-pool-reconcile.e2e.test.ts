import assert from "node:assert/strict";
import { installId } from "./cloud-setup.server";
import { eq } from "drizzle-orm";
import { db, cuid, pool } from "@/lib/db";
import { readyPoolSettings as settings, readyPoolConfig as config, readyPoolPair as pair, readyPoolBox as box, readyPoolEvent as event } from "@/lib/db/schema/ready-pool";
import { disableReadyPool, setPoolTarget } from "./ready-pool-store";
import { reconcileReadyPool } from "./ready-pool.server";
import { poolLabels } from "./ready-pool";

const environment = `dev-race-${cuid()}`;
Object.assign(process.env, { READY_POOL_ENVIRONMENT: environment, READY_POOL_TEST_IMAGE: "9876",
  DEV_SECURED_ANSIBLE_REPO: "https://pool-test.invalid/repo", DEV_SECURED_ANSIBLE_BRANCH: "test", CONTROLCLAW_HCLOUD_TOKEN: "stub" });
const commit = "a".repeat(40);
const originalFetch = globalThis.fetch;
let entered!: () => void, release!: () => void;
const creating = new Promise<void>((resolve) => { entered = resolve; });
const paused = new Promise<void>((resolve) => { release = resolve; });
let network: { id: number; labels: Record<string, string> } | null = null;
let mutations = 0;
let imageUnavailable = false;
let racingClaim: string | null = null;
globalThis.fetch = (async (input, init) => {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  if (method !== "GET") mutations++;
  if (url.pathname.endsWith("/info/refs")) return new Response(`${commit}\trefs/heads/test\n`);
  if (url.pathname === "/v1/images/9876" && imageUnavailable) throw new Error("image lookup unavailable");
  if (url.pathname === "/v1/images/9876") return Response.json({ image: { id: 9876, status: "available",
    labels: { "cc-env": environment, "cc-pool-test-image": "true", "cc-ansible-commit": commit } } });
  if (["/v1/servers/987655", "/v1/servers/987656"].includes(url.pathname) && racingClaim) {
    // The allocator took a ready-inventory snapshot, but ownership commits while
    // its provider read is in flight. The late missing-server result cannot revoke it.
    await db.update(pair).set({ state: "claimed", organizationId: "test-race-owner", claimedAt: new Date() }).where(eq(pair.id, racingClaim));
    return Response.json({ error: { code: "not_found", message: "missing" } }, { status: 404 });
  }
  if (url.pathname === "/v1/networks" && method === "POST") {
    const body = JSON.parse(String(init?.body));
    network = { id: 987654, labels: body.labels };
    entered();
    await paused;
    return Response.json({ network });
  }
  if (url.pathname === "/v1/networks/987654") {
    assert.ok(network);
    if (method === "DELETE") { network = null; return new Response(null, { status: 204 }); }
    return Response.json({ network });
  }
  if (["/v1/servers", "/v1/networks", "/v1/firewalls"].includes(url.pathname) && method === "GET") {
    assert.ok(url.searchParams.get("label_selector")?.includes(`cc-env==${environment}`));
    const kind = url.pathname.split("/").at(-1)!;
    return Response.json({ [kind]: kind === "networks" && network ? [network] : [] });
  }
  throw new Error(`Unexpected provider request: ${method} ${url.pathname}`);
}) as typeof fetch;

async function main() {
  try {
    assert.deepEqual(await reconcileReadyPool(), { disabled: true });
    assert.equal(await db.query.readyPoolSettings.findFirst({ where: eq(settings.environment, environment) }), undefined,
      "disabled cron must not even seed settings");
    await setPoolTarget({ size: "small", location: "nbg1", targetCount: 1 });
    const first = reconcileReadyPool();
    await creating;
    assert.deepEqual(await reconcileReadyPool(), { busy: true }, "concurrent refill cannot allocate past the lease");
    await disableReadyPool();
    release();
    await first;
    const rows = await db.select().from(pair).where(eq(pair.environment, environment));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, "retiring");
    assert.equal(rows[0].networkId, 987654, "the late create response remains tracked for deletion");
    // The pool's labels, and this install's `cc-install` (own-cloud-key phase 2).
    assert.deepEqual(network!.labels, { ...poolLabels(environment, rows[0].id), "cc-install": await installId() });
    assert.equal(mutations, 1, "kill fences the next provider create, including both servers");
    await reconcileReadyPool();
    assert.equal(network, null, "the next reconciliation deletes the late network");
    assert.equal((await db.select().from(pair).where(eq(pair.id, rows[0].id)))[0].state, "deleted");
    assert.equal(mutations, 2);
    console.log("ready-pool refill: concurrent lease, kill during create, late-response cleanup passed");

    await setPoolTarget({ size: "small", location: "nbg1", targetCount: 1 });
    const cfg = (await db.select().from(config).where(eq(config.environment, environment))).find((c) => c.size === "small" && c.location === "nbg1")!;
    await db.update(config).set({ nextAttemptAt: new Date(Date.now() + 3600_000) }).where(eq(config.id, cfg.id));
    racingClaim = cuid();
    await db.insert(pair).values({ id: racingClaim, environment, configId: cfg.id, size: "small", location: "nbg1", state: "ready",
      generation: 1, imageId: 9876, ansibleCommit: commit, ansibleRepo: "https://pool-test.invalid/repo", ansibleBranch: "test",
      expiresAt: new Date(Date.now() + 3600_000) });
    const member = cuid();
    await db.insert(box).values({ id: member, environment, pairId: racingClaim, role: "mitm", serverId: 987655,
      tokenHash: "a".repeat(64), tokenExpiresAt: new Date(Date.now() + 3600_000), ready: true, lastSeenAt: new Date() });
    await db.insert(box).values({ id: cuid(), environment, pairId: racingClaim, role: "openclaw", serverId: 987656,
      tokenHash: "c".repeat(64), tokenExpiresAt: new Date(Date.now() + 3600_000), ready: true, lastSeenAt: new Date() });
    await reconcileReadyPool();
    assert.equal((await db.query.readyPoolPair.findFirst({ where: eq(pair.id, racingClaim) }))!.state, "claimed");
    assert.equal((await db.query.readyPoolBox.findFirst({ where: eq(box.id, member) }))!.tokenHash, "a".repeat(64));
    assert.equal(mutations, 2, "retirement cannot act on a claim from an old inventory snapshot");
    console.log("ready-pool refill: a concurrent committed claim keeps ownership and enrollment passed");

    await db.delete(pair).where(eq(pair.id, racingClaim));
    const stale = cuid();
    await db.insert(pair).values({ id: stale, environment, configId: cfg.id, size: "small", location: "nbg1", state: "ready",
      generation: 1, imageId: 9876, ansibleCommit: commit, ansibleRepo: "https://pool-test.invalid/repo", ansibleBranch: "test",
      expiresAt: new Date(Date.now() + 3600_000) });
    await db.insert(box).values((["mitm", "openclaw"] as const).map((role) => ({ id: cuid(), environment, pairId: stale, role,
      tokenHash: "b".repeat(64), tokenExpiresAt: new Date(Date.now() + 3600_000), ready: true,
      lastSeenAt: new Date(Date.now() - 11 * 60_000) })));
    imageUnavailable = true;
    await reconcileReadyPool();
    const retired = await db.query.readyPoolPair.findFirst({ where: eq(pair.id, stale) });
    assert.equal(retired?.state, "retiring", "dead workers cannot occupy a target slot until the 72-hour expiry");
    assert.equal(retired?.error, "pool_idle_stale");
    assert.ok((await db.select().from(box).where(eq(box.pairId, stale))).every((b) => b.tokenHash === null));
    assert.equal(mutations, 2, "stale enrollment is revoked before any provider mutation");
    console.log("ready-pool refill: idle heartbeat expiry retires the pair and revokes enrollment passed");
    await db.update(pair).set({ state: "warming", createdAt: new Date(Date.now() - 11 * 60_000) }).where(eq(pair.id, stale));
    await reconcileReadyPool();
    assert.equal((await db.query.readyPoolPair.findFirst({ where: eq(pair.id, stale) }))!.state, "warming", "a pair warming for 11 minutes is still given time");
    await db.update(pair).set({ createdAt: new Date(Date.now() - 21 * 60_000) }).where(eq(pair.id, stale));
    await reconcileReadyPool();
    assert.equal((await db.query.readyPoolPair.findFirst({ where: eq(pair.id, stale) }))!.error, "pool_warm_timeout");
    await db.delete(pair).where(eq(pair.environment, environment));
    await disableReadyPool();
    const untouched = await db.query.readyPoolSettings.findFirst({ where: eq(settings.environment, environment) });
    assert.deepEqual(await reconcileReadyPool(), { disabled: true });
    assert.deepEqual(await db.query.readyPoolSettings.findFirst({ where: eq(settings.environment, environment) }), untouched,
      "disabled cron leaves the existing settings row byte-for-byte unchanged");

  } finally {
    release?.(); globalThis.fetch = originalFetch;
    await db.delete(event).where(eq(event.environment, environment));
    await db.delete(pair).where(eq(pair.environment, environment));
    await db.delete(config).where(eq(config.environment, environment));
    await db.delete(settings).where(eq(settings.environment, environment));
    await pool.end();
  }
}
main().catch((error) => { console.error(error); process.exit(1); });
