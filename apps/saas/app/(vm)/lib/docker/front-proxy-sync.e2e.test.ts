/**
 * The front proxy's sync (`syncOn`, docs/plans/docker-provider.md §3.5) against the fake Docker:
 * the order (the config loaded before a network is joined), every agents subnet refused, a sync that
 * stopped halfway, the other-console refusal, and which networks and containers count as this
 * console's. DB-backed: the names come from `vm` rows. The same on real Docker is
 * `front-proxy.e2e.test.ts`.
 * Run: node scripts/run-tests.mjs db "app/(vm)/lib/docker/front-proxy-sync"
 */
import assert from "node:assert/strict";
import { eq, inArray } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { organization } from "@/lib/db/schema/auth";
import { dockerHost } from "@/lib/db/schema/docker-host";
import { vm } from "@/lib/db/schema/vm";
import { LABEL, MANAGED_BY, orgNetworks, shortId } from "./docker-box";
import { FakeDocker } from "./fake-docker.testkit";
import { CONFIG_FILE, LOADED_CONFIG_FILE, OTHER_CONSOLE, frontProxyNames, proxyAddressOn } from "./front-proxy";
import { syncOn } from "./front-proxy.server";

let fails = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).stack?.split("\n").slice(0, 3).join(" | ")}`);
  }
}

const INSTALL = `fpsync${cuid().slice(0, 10)}`;
const names = frontProxyNames(shortId(INSTALL));
const SUFFIX = "agents.example.test";
// A real host row (made in main): the network cleanup asks for an organization's rows on it.
const host = { id: `fpshost${cuid().slice(0, 10)}`, publicNames: { mode: "domain" as const, domain: SUFFIX } };

const orgs: string[] = [];
const vms: string[] = [];
async function org(prefix: string): Promise<string> {
  const id = `${prefix}${cuid().slice(0, 10)}`;
  await db.insert(organization).values({ id, name: `Sync ${id}`, slug: id });
  orgs.push(id);
  return id;
}

/** A fake host with one organization's networks as `ensureOrgNetworks` makes them. */
function orgNets(fake: FakeDocker, o: string, third: number, install = INSTALL) {
  const n = orgNetworks(install, o);
  const labels = { [LABEL.managedBy]: MANAGED_BY, [LABEL.install]: install, [LABEL.org]: o, [LABEL.role]: "network" };
  fake.nets.set(n.agents, { labels, subnet: `172.31.${third}.0/24`, internal: true });
  fake.nets.set(n.outside, { labels, subnet: `172.31.${third + 1}.0/24`, internal: false });
  return { ...n, subnet: `172.31.${third}.0/24` };
}

async function box(fake: FakeDocker, o: string, net: string, ip: string, opts: { role?: string; install?: string; row?: boolean; running?: boolean } = {}) {
  const id = `fps-${cuid()}`;
  const name = `fps${cuid().slice(0, 8).toLowerCase()}`;
  if (opts.row !== false) {
    await db.insert(vm).values({ id, organizationId: o, name, domainSuffix: SUFFIX, role: "openclaw", status: "running", provider: "hetzner", secured: true });
    vms.push(id);
  }
  fake.boxes.set(`cc-x-${name}`, {
    labels: { [LABEL.managedBy]: MANAGED_BY, [LABEL.install]: opts.install ?? INSTALL, [LABEL.org]: o, [LABEL.vm]: id, [LABEL.role]: opts.role ?? "agent" },
    networks: new Map([[net, ip]]),
    state: opts.running === false ? "exited" : "running",
    memoryMb: 4096,
    image: "x",
    files: "",
    fs: new Map(),
  });
  return { id, hostname: `${name}.${SUFFIX}` };
}

const proxyNets = (fake: FakeDocker) => [...(fake.boxes.get(names.container)?.networks.keys() ?? [])];
const cfgOf = (fake: FakeDocker) => fake.boxes.get(names.container)?.fs.get(CONFIG_FILE) ?? "";
const idx = (fake: FakeDocker, pred: (c: string[]) => boolean) => fake.calls.findIndex(pred);

async function main() {
  console.log("front proxy sync (fake Docker)");
  const A = await org("fpsa");
  const B = await org("fpsb");
  const now = new Date();
  await db.insert(dockerHost).values({ id: host.id, organizationId: A, name: "Sync host", kind: "local", createdAt: now, updatedAt: now });
  // Each organization's firewall row on the host, as a create writes it before it makes the
  // networks: with it, a network with no box yet is not cleaned up.
  for (const o of [A, B]) {
    const id = `fps-${cuid()}`;
    await db.insert(vm).values({ id, organizationId: o, name: `mitm-${cuid().slice(0, 8)}`, domainSuffix: SUFFIX, role: "mitm", status: "running", provider: "docker", secured: true, dockerHostId: host.id });
    vms.push(id);
  }

  await check("first sync: proxy made, config checked and started BEFORE it joins the agents network", async () => {
    const fake = new FakeDocker();
    const a = orgNets(fake, A, 40);
    const agent = await box(fake, A, a.agents, "172.31.40.10");
    const r = await syncOn(fake.target(), host, INSTALL);
    assert.equal(r.state, "running");
    assert.equal(r.routes, 2); // its name and its widget sandbox
    const check = idx(fake, (c) => c[0] === "run" && c.includes("--rm") && c.includes("-c"));
    const start = idx(fake, (c) => c[0] === "start" && c.at(-1) === names.container);
    const connect = idx(fake, (c) => c[0] === "network" && c[1] === "connect" && c.includes(a.agents));
    assert.ok(check >= 0 && start > check && connect > start, `check ${check}, start ${start}, connect ${connect}`);
    assert.deepEqual(fake.boxes.get(names.container)!.networks.get(a.agents), proxyAddressOn(a.subnet));
    assert.ok(cfgOf(fake).includes(`-m str ${agent.hostname} }`));
    assert.ok(cfgOf(fake).includes(`-m str sandbox.${agent.hostname} }`), "the widget sandbox's own name");
    assert.equal(fake.boxes.get(names.container)!.fs.get(LOADED_CONFIG_FILE), cfgOf(fake));
  });

  await check("a second organization: reloaded with its subnet refused BEFORE the proxy joins its network", async () => {
    const fake = new FakeDocker();
    const a = orgNets(fake, A, 40);
    const b = orgNets(fake, B, 42);
    await box(fake, A, a.agents, "172.31.40.10");
    await syncOn(fake.target(), host, INSTALL);
    await box(fake, B, b.agents, "172.31.42.10");
    fake.calls.length = 0;
    const r = await syncOn(fake.target(), host, INSTALL);
    assert.equal(r.routes, 4);
    const kill = idx(fake, (c) => c[0] === "kill");
    const connect = idx(fake, (c) => c[0] === "network" && c[1] === "connect" && c.includes(b.agents));
    assert.ok(kill >= 0 && connect > kill, `kill ${kill}, connect ${connect}`);
    assert.match(cfgOf(fake), new RegExp(`reject if \\{ src 172\\.31\\.40\\.0/24 172\\.31\\.42\\.0/24 \\}`));
  });

  await check("every agents subnet of this console is refused, also one the proxy is not on", async () => {
    const fake = new FakeDocker();
    const a = orgNets(fake, A, 40);
    orgNets(fake, B, 42); // B has no box yet
    await box(fake, A, a.agents, "172.31.40.10");
    await syncOn(fake.target(), host, INSTALL);
    assert.deepEqual(proxyNets(fake).sort(), [names.network, a.agents].sort());
    assert.match(cfgOf(fake), /reject if \{ src 172\.31\.40\.0\/24 172\.31\.42\.0\/24 \}/);
  });

  await check("a sync that stopped halfway (no USR2): no network joined, and the next sync reloads", async () => {
    const fake = new FakeDocker();
    const a = orgNets(fake, A, 40);
    const b = orgNets(fake, B, 42);
    await box(fake, A, a.agents, "172.31.40.10");
    await syncOn(fake.target(), host, INSTALL);
    await box(fake, B, b.agents, "172.31.42.10");
    fake.fail = "kill";
    await assert.rejects(() => syncOn(fake.target(), host, INSTALL));
    assert.ok(!proxyNets(fake).includes(b.agents), "joined a network before its config was loaded");
    // The new config is in place, the old one is still the loaded one.
    assert.notEqual(fake.boxes.get(names.container)!.fs.get(LOADED_CONFIG_FILE), cfgOf(fake));
    fake.fail = null;
    fake.calls.length = 0;
    const r = await syncOn(fake.target(), host, INSTALL);
    assert.equal(r.reloaded, true);
    assert.ok(idx(fake, (c) => c[0] === "kill") >= 0);
    assert.ok(proxyNets(fake).includes(b.agents));
  });

  await check("nothing changed: no reload", async () => {
    const fake = new FakeDocker();
    const a = orgNets(fake, A, 40);
    await box(fake, A, a.agents, "172.31.40.10");
    await syncOn(fake.target(), host, INSTALL);
    fake.calls.length = 0;
    const r = await syncOn(fake.target(), host, INSTALL);
    assert.equal(r.reloaded, false);
    assert.equal(idx(fake, (c) => c[0] === "kill" || c[0] === "cp"), -1);
  });

  await check("another console's front proxy on the host: refused, nothing made", async () => {
    const fake = new FakeDocker();
    const a = orgNets(fake, A, 40);
    await box(fake, A, a.agents, "172.31.40.10");
    fake.boxes.set("cc-other-frontproxy", {
      labels: { [LABEL.managedBy]: MANAGED_BY, [LABEL.install]: "another-console", [LABEL.role]: "frontproxy" },
      networks: new Map(),
      state: "running",
      memoryMb: 256,
      image: "x",
      files: "",
      fs: new Map(),
    });
    await assert.rejects(() => syncOn(fake.target(), host, INSTALL), (e: Error) => e.message === OTHER_CONSOLE);
    assert.equal(idx(fake, (c) => c[0] === "create" || (c[0] === "network" && c[1] === "create") || c[0] === "volume"), -1);
    assert.ok(fake.boxes.has("cc-other-frontproxy"));
  });

  await check("only this console's networks and boxes: other installs, outside networks, a non-internal one, no row", async () => {
    const fake = new FakeDocker();
    const a = orgNets(fake, A, 40);
    // Another console's organization network, named as ours would be for its own install.
    const other = orgNets(fake, B, 44, "someoneelse1");
    // An agents-named network of ours that is not internal any more.
    const loose = orgNetworks(INSTALL, B).agents;
    fake.nets.set(loose, { labels: { [LABEL.managedBy]: MANAGED_BY, [LABEL.install]: INSTALL, [LABEL.org]: B, [LABEL.role]: "network" }, subnet: "172.31.46.0/24", internal: false });
    const ok = await box(fake, A, a.agents, "172.31.40.10");
    const theirs = await box(fake, B, other.agents, "172.31.44.10", { install: "someoneelse1" });
    const onLoose = await box(fake, B, loose, "172.31.46.10");
    const onOutside = await box(fake, A, a.outside, "172.31.41.10");
    const noRow = await box(fake, A, a.agents, "172.31.40.11", { row: false });
    const r = await syncOn(fake.target(), host, INSTALL);
    assert.equal(r.routes, 2, JSON.stringify(r.skipped));
    const cfg = cfgOf(fake);
    assert.ok(cfg.includes(ok.hostname));
    for (const h of [theirs.hostname, onLoose.hostname, onOutside.hostname]) assert.ok(!cfg.includes(h), h);
    assert.ok(!cfg.includes(noRow.id));
    assert.deepEqual(proxyNets(fake).sort(), [names.network, a.agents].sort());
    assert.ok(!cfg.includes("172.31.44.0/24") && !cfg.includes("172.31.46.0/24") && !cfg.includes("172.31.41.0/24"));
  });

  await check("a box turned off keeps its route, at the fixed address it was given", async () => {
    const fake = new FakeDocker();
    const a = orgNets(fake, A, 40);
    await box(fake, A, a.agents, "172.31.40.10");
    const off = await box(fake, A, a.agents, "172.31.40.12", { running: false });
    const r = await syncOn(fake.target(), host, INSTALL);
    assert.equal(r.routes, 4, JSON.stringify(r.skipped));
    assert.match(cfgOf(fake), /server box 172\.31\.40\.12:443/);
    assert.ok(cfgOf(fake).includes(off.hostname));
  });

  await check("a box removed while the sync reads the host is left out, the sync goes on", async () => {
    const fake = new FakeDocker();
    const a = orgNets(fake, A, 40);
    const keep = await box(fake, A, a.agents, "172.31.40.10");
    await box(fake, A, a.agents, "172.31.40.11");
    const target = fake.target();
    const gone = [...fake.boxes.keys()].at(-1)!;
    // Removed between `ps` and `container inspect`, as a teardown running beside the sync would.
    const run = target.run;
    target.run = async (args, o) => {
      if (args[0] === "container" && args[1] === "inspect" && !args.includes("--format")) fake.boxes.delete(gone);
      return run(args, o);
    };
    const r = await syncOn(target, host, INSTALL);
    assert.equal(r.routes, 2);
    assert.ok(cfgOf(fake).includes(keep.hostname));
  });

  await check("the last box gone, or names off: the proxy, its network and volume removed", async () => {
    const fake = new FakeDocker();
    const a = orgNets(fake, A, 40);
    const agent = await box(fake, A, a.agents, "172.31.40.10");
    await syncOn(fake.target(), host, INSTALL);
    assert.ok(fake.volumes.has(names.volume));
    const r = await syncOn(fake.target(), { id: host.id, publicNames: { mode: "none" } }, INSTALL);
    assert.equal(r.state, "absent");
    assert.ok(!fake.boxes.has(names.container) && !fake.nets.has(names.network) && !fake.volumes.has(names.volume));
    await syncOn(fake.target(), host, INSTALL);
    for (const [n, x] of fake.boxes) if (x.labels[LABEL.vm] === agent.id) fake.boxes.delete(n);
    const gone = await syncOn(fake.target(), host, INSTALL);
    assert.equal(gone.state, "absent");
    assert.ok(!fake.boxes.has(names.container));
  });

  await check("an organization with no box and no row left: its networks are removed by the sync", async () => {
    const fake = new FakeDocker();
    const a = orgNets(fake, A, 40);
    const c = await org("fpsc");
    const gone = orgNets(fake, c, 50); // no row, no box: what a teardown left behind
    await box(fake, A, a.agents, "172.31.40.10");
    await syncOn(fake.target(), host, INSTALL);
    assert.ok(!fake.nets.has(gone.agents) && !fake.nets.has(gone.outside), "the left networks removed");
    assert.ok(fake.nets.has(a.agents) && fake.nets.has(a.outside), "a network with a box kept");
  });

  await db.delete(vm).where(inArray(vm.id, vms));
  await db.delete(dockerHost).where(eq(dockerHost.id, host.id));
  await db.delete(organization).where(inArray(organization.id, orgs));
  if (fails) {
    console.log(`${fails} failed`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
