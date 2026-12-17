/**
 * Setup on first use, the ownership labels and the label-checked delete
 * (docs/plans/own-cloud-key.md phase 2), against a fake Hetzner API and the real database.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(vm)/lib/cloud-setup.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { cloudSetup } from "@/lib/db/schema/cloud-setup";
import { resetSetupCache } from "./cloud-setup-cache";
import { ensureDefaultFirewall, ensureNoAccessKey, fixedInstallId, installId, loadCloudSetup, throwawayPublicKey } from "./cloud-setup.server";
import {
  changeServerType,
  createEgressFirewall,
  createNetwork,
  createServer,
  deleteFirewall,
  deleteFirewallWithRetry,
  deleteNetwork,
  deleteOwned,
  deleteServer,
  findServersByLabel,
  getFirewallId,
  NotOursError,
  openSshPort,
  operatorSshKeys,
  powerOffServer,
  resolveBaseImage,
  selfHostedServerName,
  removeFirewallFromServer,
  setFirewallRules,
} from "./hetzner";

// ---- fake Hetzner: resources by kind, each with its labels ----
type Res = { id: number; name: string; labels: Record<string, string>; [k: string]: unknown };
const store: Record<string, Map<number, Res>> = { servers: new Map(), networks: new Map(), firewalls: new Map(), volumes: new Map(), ssh_keys: new Map(), images: new Map() };
const calls: string[] = [];
const bodies: Array<{ path: string; body: Record<string, unknown> }> = [];
let nextId = 9000;
const SINGULAR: Record<string, string> = { servers: "server", networks: "network", firewalls: "firewall", volumes: "volume", ssh_keys: "ssh_key", images: "image" };

function matches(labels: Record<string, string>, selector: string): boolean {
  return selector.split(",").every((part) => {
    const [k, v] = part.includes("==") ? part.split("==") : part.split("=");
    return v === undefined ? k! in labels : labels[k!] === v;
  });
}

const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const href = String(url instanceof Request ? url.url : url);
  if (!href.startsWith("https://api.hetzner.cloud")) return realFetch(url as never, init);
  const u = new URL(href);
  const path = u.pathname.replace("/v1", "");
  const method = init?.method ?? "GET";
  calls.push(`${method} ${path}${u.search}`);
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const [, kind, idText] = path.split("/");
  const map = store[kind!];
  if (!map) return json(404, { error: { code: "not_found" } });
  if (method === "POST" && !idText) {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push({ path, body });
    const name = String(body.name ?? body.description ?? "");
    if ([...map.values()].some((r) => r.name === name)) return json(409, { error: { code: "uniqueness_error" } });
    const r: Res = { ...body, id: ++nextId, name, labels: (body.labels as Record<string, string>) ?? {} };
    map.set(r.id, r);
    if (kind === "servers") return json(201, { server: { ...r, public_net: { ipv4: { ip: "192.0.2.1" } } }, root_password: body.ssh_keys && (body.ssh_keys as string[]).length ? null : "pw" });
    return json(201, { [SINGULAR[kind!]!]: r });
  }
  if (method === "GET" && !idText) {
    const selector = u.searchParams.get("label_selector");
    const all = [...map.values()].filter((r) => !selector || matches(r.labels, selector));
    const page = Number(u.searchParams.get("page") ?? 1);
    const per = Number(u.searchParams.get("per_page") ?? 25);
    const slice = all.slice((page - 1) * per, page * per);
    return json(200, { [kind!]: slice, meta: { pagination: { next_page: page * per < all.length ? page + 1 : null } } });
  }
  const r = map.get(Number(idText));
  if (!r) return json(404, { error: { code: "not_found" } });
  if (method === "GET") return json(200, { [SINGULAR[kind!]!]: r });
  if (method === "POST" && path.includes("/actions/")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    bodies.push({ path, body });
    if (path.endsWith("/set_rules")) r.rules = body.rules;
    return json(201, { action: { id: ++nextId, command: path.split("/").pop(), status: "running" } });
  }
  if (method === "DELETE") {
    map.delete(r.id);
    return new Response(null, { status: 204 });
  }
  return json(404, { error: { code: "not_found" } });
}) as unknown as typeof fetch;

// ---- env ----
const KEYS = ["VERCEL_ENV", "SELF_HOSTED", "SELF_HOSTED_DEV", "CC_INSTALL_ID", "HCLOUD_NO_ACCESS_SSH_KEY", "HCLOUD_FIREWALL_ID", "HCLOUD_SSH_KEYS", "VM_PROXY_IP", "CONTROLCLAW_HCLOUD_TOKEN"];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
function env(vars: Record<string, string>) {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, { CONTROLCLAW_HCLOUD_TOKEN: "test-token", ...vars });
}
const quietWarn = console.warn;
const warnings: string[] = [];
console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));

// The row is one per database, and a developer's database may be the one a live console uses: keep
// whatever was there and put it back at the end.
let kept: typeof cloudSetup.$inferSelect | undefined;
before(async () => {
  kept = await db.query.cloudSetup.findFirst({ where: eq(cloudSetup.id, "install") });
});

async function clearSetup() {
  await db.delete(cloudSetup).where(eq(cloudSetup.id, "install"));
  resetSetupCache();
}

beforeEach(async () => {
  for (const m of Object.values(store)) m.clear();
  calls.length = 0;
  bodies.length = 0;
  warnings.length = 0;
  await clearSetup();
});

after(async () => {
  await clearSetup();
  if (kept) await db.insert(cloudSetup).values(kept);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  console.warn = quietWarn;
  globalThis.fetch = realFetch;
});

test("install id: fixed on Vercel, made once and kept elsewhere", async () => {
  assert.equal(fixedInstallId({ VERCEL_ENV: "production" }), "production");
  assert.equal(fixedInstallId({ VERCEL_ENV: "preview" }), "preview");
  assert.equal(fixedInstallId({}), null);
  assert.equal(fixedInstallId({ CC_INSTALL_ID: "Acme-1" }), "acme-1");
  assert.throws(() => fixedInstallId({ CC_INSTALL_ID: "-bad-" }));

  env({ SELF_HOSTED: "true" });
  const first = await installId();
  assert.match(first, /^cc-[a-z0-9]{1,12}$/);
  resetSetupCache();
  assert.equal(await installId(), first, "read back from the row after a restart");
  const rows = await db.select().from(cloudSetup);
  assert.equal(rows.length, 1);
  env({ VERCEL_ENV: "production" });
  assert.equal(await installId(), "production");
});

test("self-hosted: the inert key and the default firewall are made once, from the token alone", async () => {
  env({ SELF_HOSTED: "true", VM_PROXY_IP: "198.51.100.7" });
  const keyName = await ensureNoAccessKey();
  const fwId = await ensureDefaultFirewall();
  assert.ok(keyName && fwId);
  assert.equal(store.ssh_keys.size, 1);
  assert.equal(store.firewalls.size, 1);
  const key = [...store.ssh_keys.values()][0]!;
  assert.match(String(key.public_key), /^ssh-ed25519 [A-Za-z0-9+/=]+ cc-no-access-/);
  const install = await installId();
  for (const r of [key, store.firewalls.get(fwId!)!]) assert.equal(r.labels["cc-install"], install), assert.equal(r.labels["managed-by"], "controlclaw");
  const rules = store.firewalls.get(fwId!)!.rules as Array<{ direction: string; port?: string; source_ips?: string[] }>;
  assert.deepEqual(rules.filter((x) => x.direction === "in" && x.port).map((x) => [x.port, x.source_ips]), [["80", ["198.51.100.7/32"]], ["443", ["198.51.100.7/32"]]]);
  assert.ok(!rules.some((x) => x.port === "22"), "no SSH in the default firewall");
  assert.ok(!JSON.stringify(rules).includes("::/0"), "IPv4 only, as Terraform's");

  // Reused: a second create makes nothing, and the synchronous readers see them.
  resetSetupCache();
  await loadCloudSetup();
  assert.equal(await ensureNoAccessKey(), keyName);
  assert.equal(await ensureDefaultFirewall(), fwId);
  assert.equal(store.ssh_keys.size + store.firewalls.size, 2);
  assert.equal(getFirewallId(), fwId);
  assert.deepEqual(operatorSshKeys(), [keyName]);

  // A crash after Hetzner made it and before the row recorded it: found by its labels, not made again.
  await db.update(cloudSetup).set({ noAccessKeyName: null, defaultFirewallId: null }).where(eq(cloudSetup.id, "install"));
  resetSetupCache();
  assert.equal(await ensureNoAccessKey(), keyName);
  assert.equal(await ensureDefaultFirewall(), fwId);
  assert.equal(store.ssh_keys.size + store.firewalls.size, 2);
});

test("the env still wins, and the cloud never makes either", async () => {
  env({ SELF_HOSTED: "true", HCLOUD_NO_ACCESS_SSH_KEY: "mine", HCLOUD_FIREWALL_ID: "77", VM_PROXY_IP: "198.51.100.7" });
  assert.equal(await ensureNoAccessKey(), "mine");
  assert.equal(await ensureDefaultFirewall(), 77);
  env({ VERCEL_ENV: "production", VM_PROXY_IP: "198.51.100.7" });
  assert.equal(await ensureNoAccessKey(), null);
  assert.equal(await ensureDefaultFirewall(), null);
  env({ VM_PROXY_IP: "198.51.100.7" });
  assert.equal(await ensureDefaultFirewall(), null);
  assert.equal(store.ssh_keys.size + store.firewalls.size, 0);
});

test("self-hosted: a key or firewall of the same name that is not ours is a clear refusal", async () => {
  env({ SELF_HOSTED: "true", VM_PROXY_IP: "198.51.100.7" });
  const install = await installId();
  store.ssh_keys.set(1, { id: 1, name: `cc-no-access-${install}`, labels: {} });
  store.firewalls.set(2, { id: 2, name: `cc-default-${install}`, labels: {} });
  await assert.rejects(ensureNoAccessKey(), /was not made by this console/);
  await assert.rejects(ensureDefaultFirewall(), /was not made by this console/);
});

test("self-hosted default firewall needs the proxy address", async () => {
  env({ SELF_HOSTED: "true" });
  await assert.rejects(ensureDefaultFirewall(), /VM_PROXY_IP/);
});

test("self-hosted createServer: cc- name, both labels, the made key and firewall", async () => {
  env({ SELF_HOSTED: "true", VM_PROXY_IP: "198.51.100.7" });
  await createServer({ name: "atlas", serverType: "cx33", location: "nbg1", image: "ubuntu-24.04", cloudInit: "#cloud-config", labels: { "cc-role": "agent", "cc-host": "atlas" } });
  await createServer({ name: "mitm-1234abcd", serverType: "cx23", location: "nbg1", image: "ubuntu-24.04", cloudInit: "#cloud-config", labels: { "cc-role": "mitm" } });
  const servers = bodies.filter((b) => b.path === "/servers").map((b) => b.body);
  assert.deepEqual(servers.map((s) => s.name), ["cc-atlas", "cc-mitm-1234abcd"]);
  const install = await installId();
  const key = [...store.ssh_keys.values()][0]!;
  const fw = [...store.firewalls.values()][0]!;
  for (const s of servers) {
    assert.deepEqual(s.ssh_keys, [key.name]);
    assert.deepEqual(s.firewalls, [{ firewall: fw.id }]);
    assert.equal((s.labels as Record<string, string>)["cc-install"], install);
    assert.equal((s.labels as Record<string, string>)["managed-by"], "controlclaw");
  }
  assert.equal((servers[0]!.labels as Record<string, string>)["cc-host"], "atlas", "the caller's labels are kept");
  assert.equal(store.ssh_keys.size, 1, "one key for both servers");
  assert.equal(store.firewalls.size, 1, "one default firewall for both servers");
});

test("cloud createServer: name and firewall unchanged, the labels added", async () => {
  env({ VERCEL_ENV: "production", HCLOUD_FIREWALL_ID: "31", HCLOUD_NO_ACCESS_SSH_KEY: "controlclaw-no-access" });
  await createServer({ name: "atlas", serverType: "cx33", location: "nbg1", image: "ubuntu-24.04", cloudInit: "#cloud-config", labels: { "cc-role": "agent" } });
  const s = bodies.find((b) => b.path === "/servers")!.body;
  assert.equal(s.name, "atlas");
  assert.deepEqual(s.firewalls, [{ firewall: 31 }]);
  assert.deepEqual(s.ssh_keys, ["controlclaw-no-access"]);
  assert.deepEqual(s.labels, { "cc-role": "agent", "managed-by": "controlclaw", "cc-install": "production" });
  assert.equal(store.ssh_keys.size + store.firewalls.size, 0, "nothing made in the cloud");
});

test("networks, egress and SSH firewalls carry both labels", async () => {
  env({ VERCEL_ENV: "preview", VM_PROXY_IP: "198.51.100.7" });
  await createNetwork({ name: "cc-org1", ipRange: "10.0.0.0/16", networkZone: "eu-central" });
  await createEgressFirewall({ name: "cc-egress-abc", mitmPrivateIp: "10.0.0.2" });
  store.servers.set(1, { id: 1, name: "x", labels: {} });
  await openSshPort({ vmId: "abcdefgh123", serverId: 1 }).catch(() => {});
  for (const b of bodies.filter((x) => !x.path.includes("/actions/"))) assert.deepEqual([b.path, (b.body.labels as Record<string, string>)["cc-install"], (b.body.labels as Record<string, string>)["managed-by"]], [b.path, "preview", "controlclaw"]);
  assert.equal(bodies.filter((x) => !x.path.includes("/actions/")).length, 3);
});

test("delete: self-hosted refuses what it did not make, never sends the DELETE, and the teardown goes on", async () => {
  env({ SELF_HOSTED: "true" });
  const install = await installId();
  store.servers.set(1, { id: 1, name: "owners-own", labels: {} });
  store.servers.set(2, { id: 2, name: "other-console", labels: { "managed-by": "controlclaw", "cc-install": "cc-someoneelse" } });
  store.servers.set(3, { id: 3, name: "ours", labels: { "managed-by": "controlclaw", "cc-install": install } });
  // The raw helper refuses.
  await assert.rejects(deleteOwned("servers", 1), NotOursError);
  // The delete a teardown calls leaves it at Hetzner, says so, and lets the teardown remove its rows.
  const errors: string[] = [];
  const quietError = console.error;
  console.error = (...args: unknown[]) => void errors.push(args.map(String).join(" "));
  try {
    await deleteServer(1);
    await deleteServer(2);
    store.networks.set(4, { id: 4, name: "n", labels: {} });
    await deleteNetwork(4);
    store.firewalls.set(5, { id: 5, name: "f", labels: {} });
    await deleteFirewall(5);
    // The retrying delete stops at once instead of retrying eight times.
    const started = Date.now();
    await deleteFirewallWithRetry(5, 8, 1000);
    assert.ok(Date.now() - started < 900);
  } finally {
    console.error = quietError;
  }
  await deleteServer(3);
  assert.deepEqual([...store.servers.keys()], [1, 2]);
  assert.ok(store.networks.has(4) && store.firewalls.has(5));
  assert.ok(!calls.some((c) => c.startsWith("DELETE /servers/1") || c.startsWith("DELETE /servers/2") || c.startsWith("DELETE /networks") || c.startsWith("DELETE /firewalls")));
  assert.ok(errors.some((e) => e.includes("left at Hetzner") && e.includes("CC_INSTALL_ID")));
  await assert.rejects(deleteOwned("servers", 999), /404/);
});

test("changes: self-hosted refuses to power off, resize or rewire what it did not make; the cloud asks nothing", async () => {
  env({ SELF_HOSTED: "true" });
  const install = await installId();
  store.servers.set(1, { id: 1, name: "owners-own", labels: {} });
  store.firewalls.set(2, { id: 2, name: "owners-fw", labels: {} });
  store.servers.set(3, { id: 3, name: "ours", labels: { "managed-by": "controlclaw", "cc-install": install } });
  await assert.rejects(powerOffServer(1), NotOursError);
  await assert.rejects(changeServerType({ serverId: 1, serverType: "cx43", upgradeDisk: false }), NotOursError);
  await assert.rejects(setFirewallRules(2, []), NotOursError);
  assert.ok(!calls.some((c) => c.includes("/actions/")), "no action was sent");
  await powerOffServer(3);
  assert.ok(calls.includes("POST /servers/3/actions/poweroff"));
  // The firewall the owner named in HCLOUD_FIREWALL_ID is theirs to detach on /ready, label or not.
  env({ SELF_HOSTED: "true", HCLOUD_FIREWALL_ID: "2" });
  await removeFirewallFromServer(2, 3);
  assert.ok(calls.includes("POST /firewalls/2/actions/remove_from_resources"));

  env({ VERCEL_ENV: "production" });
  calls.length = 0;
  await powerOffServer(1);
  assert.deepEqual(calls, ["POST /servers/1/actions/poweroff"], "no read-back in the cloud");
});

test("delete: the cloud deletes unlabelled resources made before labels, quietly, and warns about another install's", async () => {
  env({ VERCEL_ENV: "production" });
  const debug: string[] = [];
  const quietDebug = console.debug;
  console.debug = (...args: unknown[]) => void debug.push(args.map(String).join(" "));
  try {
    store.servers.set(1, { id: 1, name: "old-box", labels: { "cc-role": "agent" } });
    store.firewalls.set(2, { id: 2, name: "cc-egress-old", labels: {} });
    store.servers.set(3, { id: 3, name: "new-box", labels: { "managed-by": "controlclaw", "cc-install": "production" } });
    store.servers.set(4, { id: 4, name: "dev-box", labels: { "managed-by": "controlclaw", "cc-install": "cc-adevdb" } });
    await deleteServer(1);
    await deleteFirewall(2);
    await deleteServer(3);
    await deleteServer(4);
  } finally {
    console.debug = quietDebug;
  }
  assert.equal(store.servers.size + store.firewalls.size, 0);
  assert.equal(debug.filter((w) => w.includes("made before labels")).length, 2);
  assert.deepEqual(warnings.filter((w) => w.includes("another console")).length, 1);
  assert.ok(!warnings.some((w) => w.includes("server 3")) && !debug.some((w) => w.includes("server 3")), "our own is deleted without a word");
});

test("cloud mode without the cloud_setup table: creates and deletes still work, labelled dev", async () => {
  env({ HCLOUD_FIREWALL_ID: "31" });
  await db.execute(sql`alter table cloud_setup rename to cloud_setup_hidden`);
  try {
    resetSetupCache();
    await createServer({ name: "atlas", serverType: "cx33", location: "nbg1", image: "ubuntu-24.04", cloudInit: "#cloud-config" });
    const s1 = bodies.find((b) => b.path === "/servers")!.body;
    assert.equal((s1.labels as Record<string, string>)["cc-install"], "dev");
    const id = [...store.servers.keys()][0]!;
    await deleteServer(id);
    assert.equal(store.servers.size, 0);
    assert.ok(warnings.some((w) => w.includes("there is no cloud_setup table yet")));
    // Self-hosted needs the table, and says so.
    env({ SELF_HOSTED: "true" });
    resetSetupCache();
    await assert.rejects(installId());
  } finally {
    await db.execute(sql`alter table cloud_setup_hidden rename to cloud_setup`);
    resetSetupCache();
  }
});

test("self-hosted: the recorded key and firewall are checked once, made again if gone, and follow VM_PROXY_IP", async () => {
  env({ SELF_HOSTED: "true", VM_PROXY_IP: "198.51.100.7" });
  const firstKey = await ensureNoAccessKey();
  const firstFw = await ensureDefaultFirewall();
  // The owner deletes both at Hetzner; a new process sees the row and finds them gone.
  store.ssh_keys.clear();
  store.firewalls.clear();
  resetSetupCache();
  assert.equal(await ensureNoAccessKey(), firstKey, "same name, made again");
  assert.equal(store.ssh_keys.size, 1);
  const secondFw = await ensureDefaultFirewall();
  assert.notEqual(secondFw, firstFw);
  assert.ok(store.firewalls.has(secondFw!));
  // The proxy moves: the next process puts the new address in the rules.
  env({ SELF_HOSTED: "true", VM_PROXY_IP: "203.0.113.9" });
  resetSetupCache();
  assert.equal(await ensureDefaultFirewall(), secondFw);
  const rules = store.firewalls.get(secondFw!)!.rules as Array<{ port?: string; source_ips?: string[] }>;
  assert.deepEqual(rules.find((x) => x.port === "443")!.source_ips, ["203.0.113.9/32"]);
  assert.ok(bodies.some((b) => b.path.endsWith("/set_rules")));
  // Rules already right: a new process reads them and leaves them alone.
  bodies.length = 0;
  resetSetupCache();
  await ensureDefaultFirewall();
  assert.ok(!bodies.some((b) => b.path.endsWith("/set_rules")), "no set_rules when nothing changed");
  // Checked once per process: after one check each, no further reads.
  await ensureNoAccessKey();
  calls.length = 0;
  await ensureNoAccessKey();
  await ensureDefaultFirewall();
  assert.deepEqual(calls, []);
});

test("names fit Hetzner's 63 characters; the install id is bounded", () => {
  assert.equal(selfHostedServerName("atlas"), "cc-atlas");
  assert.equal(selfHostedServerName("cc-atlas"), "cc-atlas");
  const long = "a".repeat(63);
  const name = selfHostedServerName(long);
  assert.equal(name.length, 63);
  assert.match(name, /^cc-a+-[0-9a-f]{8}$/);
  assert.notEqual(selfHostedServerName("a".repeat(62) + "b"), name, "two long handles stay apart");
  assert.equal(fixedInstallId({ CC_INSTALL_ID: "x".repeat(40) }), "x".repeat(40));
  assert.throws(() => fixedInstallId({ CC_INSTALL_ID: "x".repeat(41) }));
  assert.ok(`cc-no-access-${"x".repeat(40)}`.length <= 63 && `cc-default-${"x".repeat(40)}`.length <= 63);
});

test("listings: every page, and self-hosted base images only from this install", async () => {
  env({ VERCEL_ENV: "production" });
  for (let i = 1; i <= 120; i++) store.servers.set(i, { id: i, name: `s${i}`, labels: { "cc-vm": "v1" } });
  assert.equal((await findServersByLabel("cc-vm==v1")).length, 120);

  env({ SELF_HOSTED: "true" });
  const install = await installId();
  store.images.set(50, { id: 50, name: "theirs", labels: { "controlclaw-base": "", "managed-by": "controlclaw", "cc-install": "cc-other" }, status: "available", created: "2026-12-01T00:00:00Z" });
  assert.equal(await resolveBaseImage(), "ubuntu-24.04", "another install's image is not booted");
  store.images.set(51, { id: 51, name: "ours", labels: { "controlclaw-base": "", "managed-by": "controlclaw", "cc-install": install }, status: "available", created: "2026-12-01T00:00:00Z" });
  assert.equal(await resolveBaseImage(), 51);
});

test("throwaway public key is a valid OpenSSH line", () => {
  const line = throwawayPublicKey("c");
  const [type, blob, comment] = line.split(" ");
  assert.equal(type, "ssh-ed25519");
  assert.equal(comment, "c");
  assert.equal(Buffer.from(blob!, "base64").length, 4 + 11 + 4 + 32);
});
