/**
 * DB-backed tests for creating boxes in Docker (docs/plans/docker-provider.md §3, stage F3), against
 * a fake Docker that keeps networks, containers and images in memory and records every call: the
 * firewall and agents, their rows, labels and first-boot files, the egress lock, power and memory,
 * the call into a box, cleanup of a failed create, and the teardown.
 * Run: node scripts/run-tests.mjs db "app/(vm)/lib/docker/docker-provision"
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { organization } from "@/lib/db/schema/auth";
import { dockerHost } from "@/lib/db/schema/docker-host";
import { vm } from "@/lib/db/schema/vm";
import { FakeDocker } from "./fake-docker.testkit";
import { removeDockerHost } from "./docker-hosts.server";
import { LABEL } from "./docker-box";
import { boxSize } from "@/app/(vm)/lib/box-sizes";

process.env.SELF_HOSTED = "true";
// The base image path (no release image, no GitHub), whatever a developer's .env names. The release
// image is chosen in its own check.
process.env.DOCKER_BOX_IMAGE = "base";
if (!process.env.SECRETS_ENCRYPTION_KEY) process.env.SECRETS_ENCRYPTION_KEY = randomBytes(32).toString("base64");
if (!process.env.VM_CALLBACK_BASE_URL) process.env.VM_CALLBACK_BASE_URL = "https://console.example.test";
if (!process.env.ACME_EMAIL) process.env.ACME_EMAIL = "ops@example.test";
if (!process.env.VM_DOMAIN_SUFFIX) process.env.VM_DOMAIN_SUFFIX = "agents.example.test";

let fails = 0;
let resetFake: (() => void) | null = null;
async function check(name: string, fn: () => Promise<void>) {
  resetFake?.();
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).stack?.split("\n").slice(0, 3).join(" | ")}`);
  }
}

const orgs: string[] = [];
const users: string[] = [];
async function freshOrg(): Promise<string> {
  const id = `dkr-${cuid()}`;
  await db.insert(organization).values({ id, name: `Docker ${id.slice(-6)}`, slug: id, createdAt: new Date() });
  orgs.push(id);
  return id;
}
async function readyHost(org: string): Promise<string> {
  const id = cuid();
  const now = new Date();
  await db.insert(dockerHost).values({ id, organizationId: org, name: "This machine", kind: "local", createdAt: now, updatedAt: now,
    lastCheck: { ok: true, problem: null, serverVersion: "29.1.3", composeVersion: "2.40.3", arch: "x86_64", os: "Ubuntu", rootless: false, freeSubnetPairs: 120, ms: 1 }, lastCheckedAt: now });
  return id;
}
const slug = () => `dk${cuid().slice(0, 10).toLowerCase()}`;
let fakeRef: FakeDocker | null = null;
/** A Docker agent of these tests whose container the fake still has (teardown keeps rows). */
async function liveAgent() {
  const rows = await db.select().from(vm).where(inArray(vm.organizationId, orgs));
  const row = rows.find((r) => r.provider === "docker" && r.role === "openclaw" && r.docker && fakeRef!.boxes.get(r.docker.container)?.labels[LABEL.install] !== undefined && fakeRef!.boxes.get(r.docker.container)!.labels[LABEL.install] !== "someone-else");
  assert.ok(row, "no live agent");
  return row;
}

async function main() {
  const p = await import("./docker-provision.server");
  const fake = new FakeDocker();
  fakeRef = fake;
  // A check that fails midway must not leave its injected failure for the next one.
  resetFake = () => (fake.fail = null);
  const hosts = await import("./docker-hosts.server");
  hosts.dockerConnect.connect = async () => fake.target();
  console.log("Boxes in Docker");

  const org = await freshOrg();
  const host = await readyHost(org);
  let agentId = "";
  const name1 = slug();

  await check("the first agent: the organization's firewall and networks, then the agent, all labelled", async () => {
    const created = await p.provisionDockerAgent({ organizationId: org, name: name1, hostId: host, size: "standard" });
    agentId = created.id;
    assert.equal(created.provider, "docker");
    assert.equal(created.status, "initializing");
    assert.equal(created.role, "openclaw");
    assert.ok(created.bootstrapTokenHash);
    const fw = (await db.query.vm.findFirst({ where: (t, { and, eq }) => and(eq(t.organizationId, org), eq(t.role, "mitm")) }))!;
    assert.equal(fw.provider, "docker");
    assert.equal(fw.status, "initializing");
    const subnets = fw.docker!.subnets!;
    assert.equal(fw.privateIp, subnets.agents.replace(/\.0\/24$/, ".2"));
    assert.equal(created.privateIp, subnets.agents.replace(/\.0\/24$/, ".10"));
    // The networks: agents internal, outside not; both this install's and this organization's.
    const agentsNet = fake.nets.get(fw.docker!.agentsNetwork)!;
    assert.equal(agentsNet.internal, true);
    assert.equal(fake.nets.get(fw.docker!.outsideNetwork)!.internal, false);
    assert.equal(agentsNet.labels[LABEL.org], org);
    // The containers: running, labelled with their rows, the agent on outside for its first boot.
    const fwBox = fake.boxes.get(fw.docker!.container)!;
    const agentBox = fake.boxes.get(created.docker!.container)!;
    assert.equal(fwBox.state, "running");
    assert.equal(agentBox.labels[LABEL.vm], created.id);
    assert.equal(agentBox.labels[LABEL.role], "agent");
    assert.ok(agentBox.networks.has(fw.docker!.outsideNetwork));
    assert.equal(agentBox.memoryMb, boxSize("standard")!.ramGb * 1024);
    // The first-boot files: root's, the vars 0600 with what the role needs.
    assert.ok(agentBox.files.includes("600 0:0 root/cc-ansible-vars.json"));
    assert.ok(agentBox.files.includes("700 0:0 root/cc-first-boot.sh"));
    for (const v of [`"vm_id":"${created.id}"`, `"box_role":"openclaw"`, `"mitm_box_private_ip":"${fw.privateIp}"`, `"proxy_ip":"${subnets.agents.replace(/\.0\/24$/, ".254")}"`, `"controlclaw_in_container":"true"`, `"swap_size_mb":"0"`, `"disk_encryption":"false"`]) {
      assert.ok(agentBox.files.includes(v), v);
    }
    assert.match(fwBox.files, /"box_role":"mitm"/);
    assert.ok(fwBox.files.includes(`"mitm_private_subnet":"${subnets.agents}"`));
  });

  await check("a second agent: the same firewall, the next address", async () => {
    const before = fake.calls.filter((c) => c[0] === "network" && c[1] === "create").length;
    const second = await p.provisionDockerAgent({ organizationId: org, name: slug(), hostId: host });
    const fw = (await db.query.vm.findFirst({ where: (t, { and, eq }) => and(eq(t.organizationId, org), eq(t.role, "mitm")) }))!;
    assert.equal(second.privateIp, fw.docker!.subnets!.agents.replace(/\.0\/24$/, ".11"));
    assert.equal(fake.calls.filter((c) => c[0] === "network" && c[1] === "create").length, before);
  });

  await check("/ready locks the agent's egress: off `outside`; the firewall keeps it", async () => {
    const row = (await db.query.vm.findFirst({ where: eq(vm.id, agentId) }))!;
    await p.lockDockerEgress(row);
    await p.lockDockerEgress(row); // idempotent
    assert.ok(!fake.boxes.get(row.docker!.container)!.networks.has(row.docker!.outsideNetwork));
    const fw = (await db.query.vm.findFirst({ where: (t, { and, eq }) => and(eq(t.organizationId, org), eq(t.role, "mitm")) }))!;
    await p.lockDockerEgress(fw);
    assert.ok(fake.boxes.get(fw.docker!.container)!.networks.has(fw.docker!.outsideNetwork));
  });

  await check("power, memory and state", async () => {
    const row = (await db.query.vm.findFirst({ where: eq(vm.id, agentId) }))!;
    await p.powerDockerBox(row, "off");
    assert.equal((await p.dockerBoxState(row)).state, "stopped");
    await p.powerDockerBox(row, "on");
    assert.equal((await p.dockerBoxState(row)).state, "running");
    await p.setDockerBoxMemory(row, 8);
    assert.equal(fake.boxes.get(row.docker!.container)!.memoryMb, 8192);
    const after = (await db.query.vm.findFirst({ where: eq(vm.id, agentId) }))!;
    assert.equal(after.ramGb, 8);
    assert.equal(after.docker!.memoryMb, 8192);
    await assert.rejects(() => p.setDockerBoxMemory(after, 3), /Pick one of/);
  });

  await check("a console call goes into the box, the token on curl's stdin", async () => {
    const res = await p.dockerAgentRequest(agentId, "/status", "GET", "the-token");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    const exec = fake.calls.findLast((c) => c[0] === "exec")!;
    assert.deepEqual(exec.slice(0, 3), ["exec", "-i", "--"]);
    assert.ok(!exec.join(" ").includes("the-token"));
    assert.ok(fake.execs.at(-1)!.stdin.includes("Authorization: Bearer the-token"));
    // Another install's container under the name gets no token: the labels are checked first.
    const row = (await db.query.vm.findFirst({ where: eq(vm.id, agentId) }))!;
    const labels = fake.boxes.get(row.docker!.container)!.labels;
    const mine = labels[LABEL.install];
    labels[LABEL.install] = "someone-else";
    const before = fake.execs.length;
    const refused = await p.dockerAgentRequest(agentId, "/status", "GET", "the-token");
    labels[LABEL.install] = mine;
    assert.equal(refused.status, 502);
    assert.equal(fake.execs.length, before);
  });

  await check("a failed create removes its container and row; the firewall stays", async () => {
    fake.fail = "start --";
    const name = slug();
    await assert.rejects(() => p.provisionDockerAgent({ organizationId: org, name, hostId: host }), /Docker could not start/);
    fake.fail = null;
    assert.equal(await db.query.vm.findFirst({ where: eq(vm.name, name) }), undefined);
    assert.ok(![...fake.boxes.keys()].some((n) => n.endsWith(`-${name}`)));
    assert.ok(await db.query.vm.findFirst({ where: (t, { and, eq }) => and(eq(t.organizationId, org), eq(t.role, "mitm")) }));
  });

  await check("a host with boxes cannot be removed", async () => {
    await assert.rejects(() => removeDockerHost(org, host), /still run on this host/);
  });

  await check("teardown: a container that is not ours is left alone, and the networks it is on are kept whole", async () => {
    const rows = await db.select().from(vm).where(eq(vm.organizationId, org));
    const fw = rows.find((r) => r.role === "mitm")!;
    // Another install's container under an agent's name.
    const agent = rows.find((r) => r.role === "openclaw")!;
    fake.boxes.get(agent.docker!.container)!.labels[LABEL.install] = "someone-else";
    await p.teardownDockerBox(agent);
    assert.ok(fake.boxes.has(agent.docker!.container), "another install's container was removed");
    for (const r of rows.filter((x) => x.role === "openclaw" && x.id !== agent.id)) await p.teardownDockerBox(r);
    // The foreign one is not this install's, so the firewall counts as the last box; but it is still
    // on the agents network, which Docker will not remove, so both networks are kept, whole.
    await p.teardownDockerBox(fw);
    assert.ok(!fake.boxes.has(fw.docker!.container));
    assert.ok(fake.nets.has(fw.docker!.agentsNetwork) && fake.nets.has(fw.docker!.outsideNetwork));
    // Once it is gone, the next firewall's teardown would take them; here, by hand.
    fake.boxes.delete(agent.docker!.container);
  });

  await check("two creates at once get two addresses", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    const [x, y] = await Promise.all([p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h }), p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h })]);
    assert.notEqual(x.privateIp, y.privateIp);
  });

  await check("a dropped connection is not a gone box; Docker's no-such is", async () => {
    const row = await liveAgent();
    fake.fail = "inspect --format {{json .}}";
    await assert.rejects(() => p.dockerBoxState(row), /could not read the state/);
    fake.fail = null;
    const gone = { ...row, docker: { ...row.docker!, container: "cc-none-gone" } };
    assert.equal((await p.dockerBoxState(gone)).state, "missing");
  });

  await check("a lock that fails stops the agent and says so", async () => {
    const live = await liveAgent();
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, live.id));
    const row = (await db.query.vm.findFirst({ where: eq(vm.id, live.id) }))!;
    fake.fail = "network disconnect";
    await assert.rejects(() => p.lockDockerEgress(row));
    await p.failClosedDockerEgress(row);
    fake.fail = null;
    assert.equal(fake.boxes.get(row.docker!.container)!.state, "exited");
    const after = (await db.query.vm.findFirst({ where: eq(vm.id, row.id) }))!;
    assert.equal(after.status, "error");
    assert.match(after.errorMessage ?? "", /could not be locked/);
  });

  await check("networks left from an earlier firewall are used with their own subnets", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    const first = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    const fw = (await db.query.vm.findFirst({ where: (t, { and, eq }) => and(eq(t.organizationId, o), eq(t.role, "mitm")) }))!;
    const subnets = fw.docker!.subnets!;
    // The boxes go, the networks stay (as when `network rm` failed), and the rows are removed.
    fake.boxes.delete(first.docker!.container);
    fake.boxes.delete(fw.docker!.container);
    await db.delete(vm).where(eq(vm.organizationId, o));
    // Something else takes the next free pair meanwhile: the old networks must still be used.
    fake.nets.set("someone-else", { labels: {}, subnet: "172.31.40.0/24", internal: false });
    const again = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    const fw2 = (await db.query.vm.findFirst({ where: (t, { and, eq }) => and(eq(t.organizationId, o), eq(t.role, "mitm")) }))!;
    assert.deepEqual(fw2.docker!.subnets, subnets);
    assert.equal(again.privateIp, subnets.agents.replace(/\.0\/24$/, ".10"));
  });

  await check("a firewall in error is refused, not built behind", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    await db.update(vm).set({ status: "error" }).where(eq(vm.organizationId, o));
    await assert.rejects(() => p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h }), /firewall is in error/);
  });

  await check("a box stopped outside the console is noticed; Hard reboot restarts its container", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    await db.update(vm).set({ status: "running", updatedAt: new Date(Date.now() - 60 * 60_000) }).where(eq(vm.id, a.id));
    fake.boxes.get(a.docker!.container)!.state = "exited";
    const { noticeServerOff } = await import("../stop-reason.server");
    const row = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
    const reason = await noticeServerOff(row, new Date(), { status: async () => ((await p.dockerBoxState(row)).state === "stopped" ? "off" : "running") });
    assert.equal(reason?.kind, "unexpected");
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!.status, "off");
    const { hardRebootBox, loadHardRebootTarget } = await import("../hard-reboot.server");
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, a.id));
    const before = fake.calls.filter((c) => c[0] === "restart").length;
    await hardRebootBox((await loadHardRebootTarget(a.id))!, { pairingAsked: true });
    assert.equal(fake.calls.filter((c) => c[0] === "restart").length, before + 1);
    assert.equal(fake.boxes.get(a.docker!.container)!.state, "running");
  });

  await check("creates are off with DOCKER_AGENTS_ENABLED=false, and on otherwise (no other switch)", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    process.env.DOCKER_AGENTS_ENABLED = "false";
    try {
      await assert.rejects(() => p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h }), /does not create agents in Docker/);
    } finally {
      delete process.env.DOCKER_AGENTS_ENABLED;
    }
    assert.equal((await db.select().from(vm).where(eq(vm.organizationId, o))).length, 0);
    assert.equal(process.env.DOCKER_AGENTS_CREATE, undefined);
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    assert.equal(a.status, "initializing");
  });

  await check("the host check: an arm64 server is ready when the box image has an arm64 build, and not when it has none", async () => {
    const { checkDockerHost, addLocalHost } = await import("./docker-hosts.server");
    const o = await freshOrg();
    const h = await addLocalHost(o, null as unknown as string);
    const image = "registry.example/box:arm-check";
    process.env.DOCKER_BOX_IMAGE = image;
    fake.pullable.add(image);
    fake.arch = "aarch64";
    try {
      // An index with amd64 only: refused, with the image named, from the registry (no pull).
      fake.platforms.set(image, { platforms: ["amd64"] });
      const pullsBefore = fake.calls.filter((c) => c[0] === "pull").length;
      const arm = await checkDockerHost(o, h.id);
      assert.equal(arm.lastCheck?.ok, false);
      assert.equal(
        arm.lastCheck?.problem,
        "The box image registry.example/box:arm-check has no arm64 build, so agents can't start here. Set DOCKER_BOX_IMAGE to an image with an arm64 build, or use an amd64 server.",
      );
      assert.deepEqual(arm.lastCheck?.boxImage, { image, platforms: ["amd64"], override: true });
      assert.equal(fake.calls.filter((c) => c[0] === "pull").length, pullsBefore, "the check pulls nothing");
      // Both platforms: ready.
      fake.platforms.set(image, { platforms: ["amd64", "arm64"] });
      const both = await checkDockerHost(o, h.id);
      assert.equal(both.lastCheck?.ok, true, both.lastCheck?.problem ?? "");
      // The platforms could not be read: not refused, the create's pull decides.
      const real = fake.run.bind(fake);
      fake.run = (args, stdin) => (args[0] === "manifest" ? fake.no("docker manifest is only supported on a Docker cli with experimental cli features enabled") : real(args, stdin));
      try {
        const unread = await checkDockerHost(o, h.id);
        assert.equal(unread.lastCheck?.ok, true, unread.lastCheck?.problem ?? "");
        assert.equal(unread.lastCheck?.boxImage?.platforms, null);
      } finally {
        fake.run = real;
      }
      // An architecture no image is built for.
      fake.arch = "riscv64";
      const rv = await checkDockerHost(o, h.id);
      assert.equal(rv.lastCheck?.problem, "The server is riscv64. ControlClaw's box image is built for amd64 and arm64 only, so agents cannot run there.");
    } finally {
      fake.arch = "x86_64";
      fake.platforms.delete(image);
      process.env.DOCKER_BOX_IMAGE = "base";
    }
    const amd = await checkDockerHost(o, h.id);
    assert.equal(amd.lastCheck?.ok, true, amd.lastCheck?.problem ?? "");
    assert.equal(amd.lastCheck?.desktopMemoryBytes, undefined);
    // The refusal is the page's, from the stored image: the row keeps the check's own verdict.
    {
      process.env.DOCKER_BOX_IMAGE = image;
      fake.platforms.set(image, { platforms: ["amd64"] });
      fake.arch = "aarch64";
      try {
        const v = await checkDockerHost(o, h.id);
        assert.equal(v.lastCheck?.ok, false);
        const [row] = await db.select().from(dockerHost).where(eq(dockerHost.id, h.id));
        assert.equal(row.lastCheck?.ok, true, "stored as a fact, not a verdict");
        assert.deepEqual(row.lastCheck?.boxImage?.platforms, ["amd64"]);
      } finally {
        fake.arch = "x86_64";
        fake.platforms.delete(image);
        process.env.DOCKER_BOX_IMAGE = "base";
      }
    }
    // A server over SSH with the image on localhost: the console's machine would read its own
    // registry, not the server's, so the platforms are not read and nothing is refused for them.
    {
      const local = "localhost:5000/box:dev";
      process.env.DOCKER_BOX_IMAGE = local;
      fake.pullable.add(local);
      fake.platforms.set(local, { platforms: ["amd64"] });
      fake.arch = "aarch64";
      const sshId = cuid();
      const now = new Date();
      await db.insert(dockerHost).values({ id: sshId, organizationId: o, name: "Over SSH", kind: "ssh", address: "203.0.113.9", port: 22, sshUser: "controlclaw", createdAt: now, updatedAt: now });
      const manifestsBefore = fake.calls.filter((c) => c[0] === "manifest").length;
      try {
        const v = await checkDockerHost(o, sshId);
        assert.equal(v.lastCheck?.ok, true, v.lastCheck?.problem ?? "");
        assert.deepEqual(v.lastCheck?.boxImage, { image: local, platforms: null, override: true });
        assert.equal(fake.calls.filter((c) => c[0] === "manifest").length, manifestsBefore, "no manifest read");
        // This machine reads it: its localhost is the host's.
        const here = await checkDockerHost(o, h.id);
        assert.deepEqual(here.lastCheck?.boxImage?.platforms, ["amd64"]);
      } finally {
        fake.arch = "x86_64";
        fake.platforms.delete(local);
        fake.pullable.delete(local);
        process.env.DOCKER_BOX_IMAGE = "base";
      }
    }
    // Docker Desktop: one more line, the memory its virtual machine has for every agent.
    fake.os = "Docker Desktop";
    try {
      const desk = await checkDockerHost(o, h.id);
      assert.equal(desk.lastCheck?.ok, true);
      assert.equal(desk.lastCheck?.desktopMemoryBytes, fake.memTotal);
    } finally {
      fake.os = "Ubuntu 24.04";
    }
  });

  await check("an arm64 host's older check: the old refusal asks for a new Check; a check that read an image with no arm64 build is not ready", async () => {
    const { listDockerHosts } = await import("./docker-hosts.server");
    const { readyDockerHosts, unusableDockerHosts } = await import("@/app/(vm)/components/DockerPlacement");
    const o = await freshOrg();
    const h = await readyHost(o);
    const old = "The server is arm64. ControlClaw's box image is built for amd64 (x86_64) only for now, so agents cannot run there. Use an amd64 server.";
    await db.update(dockerHost).set({ lastCheck: sql`${dockerHost.lastCheck} || ${JSON.stringify({ arch: "aarch64", ok: false, problem: old })}::jsonb` }).where(eq(dockerHost.id, h));
    // The list the Private cloud page, docker_hosts_list and New agent read.
    let [view] = await listDockerHosts(o);
    assert.equal(view.lastCheck?.ok, false);
    assert.equal(view.lastCheck?.problem, "This server was checked before arm64 servers could run agents. Check it again.");
    // Another architecture kept the same old sentence: it is told today's refusal, not to check again.
    await db.update(dockerHost).set({ lastCheck: sql`${dockerHost.lastCheck} || ${JSON.stringify({ arch: "s390x", problem: old.replace("arm64", "s390x") })}::jsonb` }).where(eq(dockerHost.id, h));
    [view] = await listDockerHosts(o);
    assert.equal(view.lastCheck?.problem, "The server is s390x. ControlClaw's box image is built for amd64 and arm64 only, so agents cannot run there.");
    assert.equal(unusableDockerHosts([view])[0]?.reason, view.lastCheck?.problem);
    // An arm64 check that read the image: ready with an arm64 build, not without one.
    const withImage = (platforms: string[]) => ({ arch: "aarch64", ok: true, problem: null, boxImage: { image: "ghcr.io/madarco/controlclaw-box:1.58.0", platforms, override: false } });
    await db.update(dockerHost).set({ lastCheck: sql`${dockerHost.lastCheck} || ${JSON.stringify(withImage(["amd64", "arm64"]))}::jsonb` }).where(eq(dockerHost.id, h));
    [view] = await listDockerHosts(o);
    assert.equal(view.lastCheck?.ok, true);
    assert.equal(readyDockerHosts([view]).length, 1);
    await db.update(dockerHost).set({ lastCheck: sql`${dockerHost.lastCheck} || ${JSON.stringify(withImage(["amd64"]))}::jsonb` }).where(eq(dockerHost.id, h));
    [view] = await listDockerHosts(o);
    assert.equal(view.lastCheck?.ok, false);
    const why = "The box image has no arm64 build yet, so agents can't start here. Use an amd64 server, or wait for a release with an arm64 build.";
    assert.equal(view.lastCheck?.problem, why);
    // New agent: offered, with the check's sentence as a note (review 907, finding A): the read is
    // advice, and the create's own pull decides.
    const { platformNote } = await import("@/app/(vm)/components/DockerPlacement");
    assert.equal(readyDockerHosts([view]).length, 1);
    assert.equal(unusableDockerHosts([view]).length, 0);
    assert.ok(platformNote(view)?.startsWith(why));
    // The row itself is not rewritten.
    const [row] = await db.select().from(dockerHost).where(eq(dockerHost.id, h));
    assert.equal(row.lastCheck?.ok, true);
  });

  await check("the image: the release a new box gets, pulled; an earlier one when it has none; refusals that reach the person", async () => {
    const { __clearUpdateAvailableCache } = await import("../update-available.server");
    const { __clearReleasesCache } = await import("../releases.server");
    const realFetch = globalThis.fetch;
    let version = "1.57.0";
    // releases.json at the commit picked: the target first, then the earlier releases.
    let earlier = ["1.56.2"];
    let github = true;
    const old = new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString();
    // GitHub, as the update dialogs read it: the branch's commits, then releases.json at the one picked.
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("https://api.github.com/")) return realFetch(input as never);
      if (!github) return new Response("rate limited", { status: 403 });
      if (url.includes("/commits")) {
        return Response.json([{ sha: "a".repeat(40), commit: { committer: { date: old }, author: { date: old }, message: "Release", verification: { verified: true } } }]);
      }
      if (url.includes("/contents/releases.json")) return Response.json([version, ...earlier].map((v) => ({ version: v, date: old.slice(0, 10), changes: ["A change."] })));
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    process.env.DOCKER_BOX_IMAGE = "";
    try {
      const o = await freshOrg();
      const h = await readyHost(o);
      fake.pullable.add("ghcr.io/madarco/controlclaw-box:1.57.0");
      const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
      assert.equal(a.docker!.image, "ghcr.io/madarco/controlclaw-box:1.57.0");
      assert.ok(fake.calls.some((c) => c[0] === "pull" && c.at(-1) === "ghcr.io/madarco/controlclaw-box:1.57.0"));
      // Created from the id the create checked, not the tag (a tag moved in between cannot slip in).
      assert.equal(fake.boxes.get(a.docker!.container)!.image, fake.imageId("ghcr.io/madarco/controlclaw-box:1.57.0"));
      // A release made without its image (1.58.0): the newest earlier one that has one (1.57.0).
      const o3 = await freshOrg();
      const h3 = await readyHost(o3);
      version = "1.58.0";
      earlier = ["1.57.1", "1.57.0", "1.56.2"];
      __clearUpdateAvailableCache();
      __clearReleasesCache();
      // On both image stores: the classic one's "manifest unknown", containerd's "failed to resolve reference".
      for (const store of ["classic", "containerd"] as const) {
        fake.imageStore = store;
        const pullsBefore = fake.calls.length;
        const b = await p.provisionDockerAgent({ organizationId: o3, name: slug(), hostId: h3 });
        assert.equal(b.docker!.image, "ghcr.io/madarco/controlclaw-box:1.57.0", store);
        for (const v of ["1.58.0", "1.57.1"]) assert.ok(fake.calls.slice(pullsBefore).some((c) => c[0] === "pull" && c.at(-1) === `ghcr.io/madarco/controlclaw-box:${v}`), `${store}: tried ${v} first`);
      }
      fake.imageStore = "classic";
      // An arm64 host: 1.58.0 and 1.57.0 are amd64 only, 1.57.1 has both. The pull's own "no matching
      // manifest" passes over 1.58.0 for 1.57.1, and 1.57.0 already on the host (amd64) is never used.
      {
        const o5 = await freshOrg();
        const h5 = await readyHost(o5);
        await db.update(dockerHost).set({ lastCheck: sql`${dockerHost.lastCheck} || '{"arch": "aarch64"}'::jsonb` }).where(eq(dockerHost.id, h5));
        fake.pullable.add("ghcr.io/madarco/controlclaw-box:1.58.0");
        fake.pullable.add("ghcr.io/madarco/controlclaw-box:1.57.1");
        fake.platforms.set("ghcr.io/madarco/controlclaw-box:1.58.0", { platforms: ["amd64"] });
        fake.platforms.set("ghcr.io/madarco/controlclaw-box:1.57.0", { platforms: ["amd64"] });
        fake.arch = "aarch64";
        try {
          for (const store of ["classic", "containerd"] as const) {
            fake.imageStore = store;
            fake.images.delete("ghcr.io/madarco/controlclaw-box:1.57.1");
            const c = await p.provisionDockerAgent({ organizationId: o5, name: slug(), hostId: h5 });
            assert.equal(c.docker!.image, "ghcr.io/madarco/controlclaw-box:1.57.1", store);
            assert.equal(fake.imageArch.get("ghcr.io/madarco/controlclaw-box:1.57.1"), "arm64");
          }
          // None of them has an arm64 build: refused with the arm64 sentence, nothing made.
          fake.platforms.set("ghcr.io/madarco/controlclaw-box:1.57.1", { platforms: ["amd64"] });
          fake.images.delete("ghcr.io/madarco/controlclaw-box:1.57.1");
          const o6 = await freshOrg();
          const h6 = await readyHost(o6);
          await db.update(dockerHost).set({ lastCheck: sql`${dockerHost.lastCheck} || '{"arch": "aarch64"}'::jsonb` }).where(eq(dockerHost.id, h6));
          const nets6 = fake.nets.size;
          await assert.rejects(
            () => p.provisionDockerAgent({ organizationId: o6, name: slug(), hostId: h6 }),
            (e: { message?: string }) =>
              e.message ===
                "The box image has no arm64 build yet, so agents can't start here. Use an amd64 server, or wait for a release with an arm64 build." ||
              assert.fail(e.message),
          );
          assert.equal((await db.select().from(vm).where(eq(vm.organizationId, o6))).length, 0);
          assert.equal(fake.nets.size, nets6, "no network made");
          const armBoxes = [...fake.boxes.values()].filter((b) => [o5, o6].includes(b.labels["bot.controlclaw.org"]));
          assert.ok(armBoxes.length > 0 && armBoxes.every((b) => b.image === fake.imageId("ghcr.io/madarco/controlclaw-box:1.57.1") && b.image.startsWith("sha256:arm64-")), "the amd64 image is never started on arm64");
        } finally {
          fake.arch = "x86_64";
          fake.imageStore = "classic";
          for (const v of ["1.58.0", "1.57.1", "1.57.0"]) fake.platforms.delete(`ghcr.io/madarco/controlclaw-box:${v}`);
          fake.pullable.delete("ghcr.io/madarco/controlclaw-box:1.58.0");
          fake.pullable.delete("ghcr.io/madarco/controlclaw-box:1.57.1");
        }
      }
      // None of them published: refused at the pull, before any row or network, and the sentence
      // reaches the person through runCreateAgent (createAgent, agents_create).
      const { runCreateAgent } = await import("@/app/(agents)/lib/create-agent.server");
      const { organizationLimitOverride } = await import("@/lib/db/schema/admin");
      const o4 = await freshOrg();
      const h4 = await readyHost(o4);
      await db.insert(organizationLimitOverride).values({ organizationId: o4, includedAgents: 5, note: "test" });
      version = "1.60.0";
      earlier = ["1.59.0"];
      __clearUpdateAvailableCache();
      __clearReleasesCache();
      const real = fake.run.bind(fake);
      const nets4 = fake.nets.size;
      await assert.rejects(
        () => runCreateAgent({ userId: "u", organizationId: o4, memberRole: "owner" }, { name: "Nope", slug: slug(), template: "blank", channels: [], dockerHostId: h4 } as never),
        (e: { message?: string }) =>
          /^The box image ghcr\.io\/madarco\/controlclaw-box:1\.60\.0 is not published or not public, nor is an earlier release's down to 1\.59\.0\. Set DOCKER_BOX_IMAGE/.test(e.message ?? "") || assert.fail(e.message),
      );
      assert.equal((await db.select().from(vm).where(eq(vm.organizationId, o4))).length, 0);
      assert.equal(fake.nets.size, nets4, "no network made");
      // The registry refusing the whole package (private, or not there): said at once, no earlier tag
      // asked for. In the classic store's words (as this box's Docker 29.1.3 prints it) and containerd's
      // (as Docker 29.7.2 prints it).
      for (const said of [
        (ref: string) => `Error response from daemon: Head "https://ghcr.io/v2/madarco/controlclaw-box/manifests/${ref.split(":").pop()}": denied`,
        () => "Error response from daemon: error from registry: denied\ndenied",
      ]) {
        const denied: string[] = [];
        fake.run = (args, stdin) => {
          if (args[0] !== "pull") return real(args, stdin);
          denied.push(args.at(-1)!);
          return fake.no(said(args.at(-1)!));
        };
        try {
          await assert.rejects(
            () => runCreateAgent({ userId: "u", organizationId: o4, memberRole: "owner" }, { name: "Nope", slug: slug(), template: "blank", channels: [], dockerHostId: h4 } as never),
            (e: { message?: string }) => /^The box image ghcr\.io\/madarco\/controlclaw-box:1\.60\.0 is not published or not public\. Set DOCKER_BOX_IMAGE/.test(e.message ?? "") || assert.fail(e.message),
          );
          assert.deepEqual(denied, ["ghcr.io/madarco/controlclaw-box:1.60.0"]);
        } finally {
          fake.run = real;
        }
      }
      // Another failure of the pull is not taken for "not published": it stops, and is said too.
      const pulls: string[] = [];
      fake.run = (args, stdin) => {
        if (args[0] !== "pull") return real(args, stdin);
        pulls.push(args.at(-1)!);
        return fake.no("Error response from daemon: Get \"https://ghcr.io/v2/\": dial tcp: lookup ghcr.io: no such host");
      };
      try {
        await assert.rejects(
          () => runCreateAgent({ userId: "u", organizationId: o4, memberRole: "owner" }, { name: "Nope", slug: slug(), template: "blank", channels: [], dockerHostId: h4 } as never),
          (e: { message?: string }) => /^Docker could not pull ghcr\.io\/madarco\/controlclaw-box:1\.60\.0\./.test(e.message ?? "") || assert.fail(e.message),
        );
        assert.deepEqual(pulls, ["ghcr.io/madarco/controlclaw-box:1.60.0"], "no earlier image tried after another failure");
      } finally {
        fake.run = real;
      }
      earlier = ["1.56.2"];
      // A release before the first image: refused before anything is made.
      const o2 = await freshOrg();
      const h2 = await readyHost(o2);
      version = "1.56.2";
      __clearUpdateAvailableCache();
      __clearReleasesCache();
      const before = fake.calls.length;
      await assert.rejects(() => p.provisionDockerAgent({ organizationId: o2, name: slug(), hostId: h2 }), /The release new agents get, 1\.56\.2, has no box image: agents in Docker need release 1\.57\.0 or later\. A release reaches new agents a day after it is made/);
      // GitHub not answering: said, with DOCKER_BOX_IMAGE as the way out.
      github = false;
      __clearUpdateAvailableCache();
      __clearReleasesCache();
      await assert.rejects(() => p.provisionDockerAgent({ organizationId: o2, name: slug(), hostId: h2 }), /could not tell which release new agents get.*DOCKER_BOX_IMAGE/);
      assert.equal(fake.calls.length, before, "no Docker call for either refusal");
      assert.equal((await db.select().from(vm).where(eq(vm.organizationId, o2))).length, 0);
      // An architecture no box image is built for: refused at create, before any Docker call.
      process.env.DOCKER_BOX_IMAGE = "base";
      await db.update(dockerHost).set({ lastCheck: sql`${dockerHost.lastCheck} || '{"arch": "riscv64"}'::jsonb` }).where(eq(dockerHost.id, h2));
      await assert.rejects(() => p.provisionDockerAgent({ organizationId: o2, name: slug(), hostId: h2 }), /The server is riscv64\. ControlClaw's box image is built for amd64 and arm64 only/);
      assert.equal(fake.calls.length, before);
    } finally {
      globalThis.fetch = realFetch;
      process.env.DOCKER_BOX_IMAGE = "base";
      __clearUpdateAvailableCache();
      __clearReleasesCache();
    }
  });

  await check("DOCKER_BOX_IMAGE on an arm64 host: an amd64 image is refused, also a plain manifest the pull takes; one with arm64 is used", async () => {
    const image = "registry.example/box:operator";
    const o = await freshOrg();
    const h = await readyHost(o);
    await db.update(dockerHost).set({ lastCheck: sql`${dockerHost.lastCheck} || '{"arch": "aarch64"}'::jsonb` }).where(eq(dockerHost.id, h));
    process.env.DOCKER_BOX_IMAGE = image;
    fake.pullable.add(image);
    fake.arch = "aarch64";
    const said = "The box image registry.example/box:operator has no arm64 build, so agents can't start here. Set DOCKER_BOX_IMAGE to an image with an arm64 build, or use an amd64 server.";
    try {
      // An index with amd64 only: the pull refuses it.
      fake.platforms.set(image, { platforms: ["amd64"] });
      await assert.rejects(() => p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h }), (e: { message?: string }) => e.message === said || assert.fail(e.message));
      // One amd64 manifest, no index: the pull takes it without a word; it is compared and removed.
      fake.platforms.set(image, { platforms: ["amd64"], single: true });
      await assert.rejects(() => p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h }), (e: { message?: string }) => e.message === said || assert.fail(e.message));
      assert.ok(!fake.images.has(image), "the wrong image it pulled is removed");
      assert.ok(fake.calls.some((c) => c[0] === "image" && c[1] === "rm" && c.at(-1) === image));
      // An amd64 copy someone pulled by hand stays, and is not used either.
      fake.images.add(image);
      fake.imageArch.set(image, "amd64");
      await assert.rejects(() => p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h }), (e: { message?: string }) => e.message === said || assert.fail(e.message));
      assert.ok(fake.images.has(image), "an image this create did not pull is left alone");
      assert.equal((await db.select().from(vm).where(eq(vm.organizationId, o))).length, 0);
      // Docker cannot say whether the image is there (a timeout): the create stops, and an image that may
      // be the operator's is never taken for one this create pulled.
      const realRun = fake.run.bind(fake);
      fake.images.delete(image);
      fake.run = (args, stdin) => (args[0] === "image" && args[1] === "inspect" && args.at(-1) === image ? fake.no("\ntimed out after 120000 ms") : realRun(args, stdin));
      const pulls = () => fake.calls.filter((c) => c[0] === "pull" || (c[0] === "image" && c[1] === "rm")).length;
      const before = pulls();
      try {
        await assert.rejects(() => p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h }), /Docker could not look at the image registry\.example\/box:operator\./);
        assert.equal(pulls(), before, "no pull and no removal after a failed look");
      } finally {
        fake.run = realRun;
      }
      fake.images.add(image);
      fake.imageArch.set(image, "amd64");
      // The host's stored check says the image has no arm64 build (as PR 906 stored it, `ok: false`):
      // that is advice for the pages, and the create's pull decides.
      const stored = { arch: "aarch64", ok: false, problem: said, boxImage: { image, platforms: ["amd64"], override: true } };
      await db.update(dockerHost).set({ lastCheck: sql`${dockerHost.lastCheck} || ${JSON.stringify(stored)}::jsonb` }).where(eq(dockerHost.id, h));
      // With an arm64 build: the pull replaces the amd64 copy, which is removed once left untagged, and
      // the agent and its firewall are made from it.
      fake.platforms.set(image, { platforms: ["amd64", "arm64"] });
      const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
      assert.equal(a.docker!.image, image);
      assert.equal(fake.imageArch.get(image), "arm64");
      assert.equal(fake.dangling.size, 0, "the amd64 copy the pull left untagged is removed");
      assert.ok(fake.calls.some((c) => c[0] === "image" && c[1] === "rm" && c.at(-1) === `sha256:amd64-${image}`));
      const boxes = [...fake.boxes.values()].filter((b) => b.labels["bot.controlclaw.org"] === o);
      assert.equal(boxes.length, 2);
      assert.ok(boxes.every((b) => b.image === fake.imageId(image) && b.image.startsWith("sha256:arm64-")));
    } finally {
      fake.arch = "x86_64";
      fake.platforms.delete(image);
      fake.pullable.delete(image);
      process.env.DOCKER_BOX_IMAGE = "base";
    }
  });

  await check("a create with Docker inside: privileged, its own stores, the role told so", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h, dockerInside: true });
    const create = fake.calls.findLast((c) => c[0] === "create" && c.includes(a.docker!.container))!;
    assert.ok(create.includes("--privileged"));
    assert.ok(!create.includes("SYS_ADMIN"));
    assert.ok(create.join(" ").includes("--mount type=volume,dst=/var/lib/docker --mount type=volume,dst=/var/lib/containerd"));
    assert.ok(fake.boxes.get(a.docker!.container)!.files.includes('"controlclaw_uses_docker":"true"'));
    assert.equal(a.docker!.dockerInside, true);
    // And an agent without it: the profile, with its CPU, process and swap limits.
    const b = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h, size: "small" });
    const plain = fake.calls.findLast((c) => c[0] === "create" && c.includes(b.docker!.container))!.join(" ");
    for (const part of ["--cap-add SYS_ADMIN", "--memory 4096m", "--memory-swap 4096m", "--cpus 2", "--pids-limit 8192"]) assert.ok(plain.includes(part), part);
    assert.ok(!plain.includes("--privileged"));
  });

  await check("two first creates race for the firewall: one firewall, two agents behind it", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    const [x, y] = await Promise.all([p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h }), p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h })]);
    const fws = (await db.select().from(vm).where(eq(vm.organizationId, o))).filter((r) => r.role === "mitm");
    assert.equal(fws.length, 1);
    assert.notEqual(x.privateIp, y.privateIp);
    assert.equal([...fake.boxes.values()].filter((b) => b.labels[LABEL.org] === o && b.labels[LABEL.role] === "firewall").length, 1);
  });

  await check("egress, never reached /ready: the sweep stops and locks it after the first-boot limit", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    // Still initializing, and older than the limit.
    await db.update(vm).set({ createdAt: new Date(Date.now() - 2 * 60 * 60_000) }).where(eq(vm.id, a.id));
    assert.ok(fake.boxes.get(a.docker!.container)!.networks.has(a.docker!.outsideNetwork));
    const swept = await p.sweepDockerEgress();
    assert.ok(swept.stopped >= 1);
    const box = fake.boxes.get(a.docker!.container)!;
    assert.equal(box.state, "exited");
    assert.ok(!box.networks.has(a.docker!.outsideNetwork));
    const after = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
    assert.equal(after.status, "error");
    assert.equal(after.docker!.egressLocked, true);
    assert.match(after.errorMessage ?? "", /did not finish setting up/);
    assert.equal(after.docker!.firstBootFailed, true);
    // Start refuses it: it could not finish its first boot with its egress locked.
    const { runResumeDocker } = await import("../pause.server");
    await assert.rejects(() => runResumeDocker(after, null as unknown as string), /never finished setting up/);
    // Locked: the next sweep and poll make no Docker call for it.
    const before = fake.calls.length;
    assert.equal(await p.ensureDockerEgressLocked(after), null);
    assert.equal(fake.calls.length, before);
  });

  await check("egress, Start from error: locked first, and refused when the lock fails", async () => {
    const { runResumeDocker } = await import("../pause.server");
    const o = await freshOrg();
    const h = await readyHost(o);
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    fake.boxes.get(a.docker!.container)!.state = "exited";
    await db.update(vm).set({ status: "error" }).where(eq(vm.id, a.id));
    fake.fail = "network disconnect";
    const stopped = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
    await assert.rejects(() => runResumeDocker(stopped, null as unknown as string), /could not be locked/);
    fake.fail = null;
    assert.equal(fake.boxes.get(a.docker!.container)!.state, "exited");
    assert.ok(fake.boxes.get(a.docker!.container)!.networks.has(a.docker!.outsideNetwork));
    const from = fake.calls.length;
    await runResumeDocker((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!, null as unknown as string);
    const order = fake.calls.slice(from).map((c) => c[0] + (c[1] === "disconnect" ? " disconnect" : ""));
    assert.ok(order.indexOf("network disconnect") < order.indexOf("start"), order.join(", "));
    assert.equal(fake.boxes.get(a.docker!.container)!.state, "running");
    assert.ok(!fake.boxes.get(a.docker!.container)!.networks.has(a.docker!.outsideNetwork));
  });

  await check("egress, the poll fails closed: a lock that fails stops the agent", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, a.id));
    fake.fail = "network disconnect";
    const r = await p.ensureDockerEgressLocked((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!);
    fake.fail = null;
    assert.equal(r, "stopped");
    assert.equal(fake.boxes.get(a.docker!.container)!.state, "exited");
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!.status, "error");
    // One stopped by a person whose lock fails: stopped all the same (harmless), its status and message stay.
    await db.update(vm).set({ status: "off", errorMessage: null }).where(eq(vm.id, a.id));
    fake.fail = "network disconnect";
    const offResult = await p.ensureDockerEgressLocked((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!).finally(() => (fake.fail = null));
    assert.equal(offResult, "stopped");
    const kept = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
    assert.equal(kept.status, "off");
    assert.equal(kept.errorMessage, null);
    // A host that cannot be reached: a running agent is not marked in error (nothing could be done).
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, a.id));
    fake.fail = "";
    const unreachable = await p.ensureDockerEgressLocked((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!).finally(() => (fake.fail = null));
    assert.equal(unreachable, "pending");
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!.status, "running");
    // And one that locks: the flag, and the getVm poll answers without another lock.
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, a.id));
    assert.equal(await p.ensureDockerEgressLocked((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!), "locked");
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!.docker!.egressLocked, true);
  });

  await check("the procedures: the cloud refuses, a member is refused, another organization's host is not found", async () => {
    const { createRouterClient, ORPCError } = await import("@orpc/server");
    const { router } = await import("@/lib/orpc.router");
    const { user } = await import("@/lib/db/schema/auth");
    const o = await freshOrg();
    const other = await freshOrg();
    const otherHost = await readyHost(other);
    const uid = `u-${cuid()}`;
    await db.insert(user).values({ id: uid, name: "Docker test", email: `${uid}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    users.push(uid);
    const as = (memberRole: "owner" | "member") => createRouterClient(router, { context: { headers: new Headers(), principal: { kind: "user", userId: uid, organizationId: o, memberRole, teamIds: [], scopes: [], clientId: "test" } } });
    const code = (c: string) => (e: unknown) => e instanceof ORPCError && e.code === c;
    await assert.rejects(() => as("member").dockerHosts.list(), code("FORBIDDEN"));
    await assert.rejects(() => as("member").dockerBoxes.setMemory({ id: "x", gb: 4 }), code("FORBIDDEN"));
    await assert.rejects(() => as("owner").dockerBoxes.setMemory({ id: "not-ours", gb: 4 }), code("NOT_FOUND"));
    await assert.rejects(() => p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: otherHost }), /No such Docker host/);
    process.env.SELF_HOSTED = "false";
    try {
      await assert.rejects(() => as("owner").dockerHosts.list(), code("FORBIDDEN"));
      await assert.rejects(() => as("owner").dockerBoxes.state({ id: "x" }), code("FORBIDDEN"));
    } finally {
      process.env.SELF_HOSTED = "true";
    }
  });

  await check("the status poll (vm.getVm) locks an agent not locked yet", async () => {
    const { createRouterClient } = await import("@orpc/server");
    const { router } = await import("@/lib/orpc.router");
    const { user } = await import("@/lib/db/schema/auth");
    const o = await freshOrg();
    const h = await readyHost(o);
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, a.id));
    const uid = `u-${cuid()}`;
    await db.insert(user).values({ id: uid, name: "Docker poll", email: `${uid}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    users.push(uid);
    const client = createRouterClient(router, { context: { headers: new Headers(), principal: { kind: "user", userId: uid, organizationId: o, memberRole: "owner", teamIds: [], scopes: [], clientId: "test" } } });
    await client.vm.getVm({ id: a.id });
    assert.ok(!fake.boxes.get(a.docker!.container)!.networks.has(a.docker!.outsideNetwork));
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!.docker!.egressLocked, true);
  });

  await check("the firewall stops and starts (the system admin's power)", async () => {
    const { runPauseVm, runResumeDocker } = await import("../pause.server");
    const o = await freshOrg();
    const h = await readyHost(o);
    await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    const fw = (await db.select().from(vm).where(eq(vm.organizationId, o))).find((r) => r.role === "mitm")!;
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, fw.id));
    await runPauseVm(o, { userId: "u", memberRole: "owner", stopReason: { kind: "person", layer: "server", at: new Date().toISOString() } as never }, { id: fw.id });
    assert.equal(fake.boxes.get(fw.docker!.container)!.state, "exited");
    await runResumeDocker((await db.query.vm.findFirst({ where: eq(vm.id, fw.id) }))!, null as unknown as string);
    assert.equal(fake.boxes.get(fw.docker!.container)!.state, "running");
    // Its `outside` is never taken away.
    assert.ok(fake.boxes.get(fw.docker!.container)!.networks.has(fw.docker!.outsideNetwork));
  });

  await check("a host gone for good is removed with its boxes forgotten", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    await assert.rejects(() => removeDockerHost(o, h), /still run on this host/);
    // A host that answers is not forgotten.
    await assert.rejects(() => removeDockerHost(o, h, { forgetBoxes: true }), /still answers/);
    fake.fail = "version";
    try {
      await removeDockerHost(o, h, { forgetBoxes: true });
    } finally {
      fake.fail = null;
    }
    assert.equal((await db.select().from(vm).where(eq(vm.organizationId, o))).length, 0);
    assert.equal((await db.select().from(dockerHost).where(eq(dockerHost.id, h))).length, 0);
  });

  await check("N1: an agent whose host does not answer says so, opens a Problem, and closes it once locked", async () => {
    const { sweepOrg } = await import("@/app/(problems)/lib/problems.server");
    const { problem } = await import("@/lib/db/schema/problems");
    const o = await freshOrg();
    const h = await readyHost(o);
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, a.id));
    fake.fail = ""; // the host does not answer at all
    assert.equal(await p.ensureDockerEgressLocked((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!), "pending");
    fake.fail = null;
    const row = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
    assert.equal(row.status, "running");
    assert.ok(row.docker!.egressPendingSince);
    await sweepOrg(o);
    const open = await db.select().from(problem).where(eq(problem.organizationId, o));
    assert.ok(open.some((x) => x.kind === "docker_egress_unlocked" && x.vmId === a.id && x.state === "open"), JSON.stringify(open.map((x) => [x.kind, x.state])));
    // Stopped (its container has no way out then): no Problem.
    await db.update(vm).set({ status: "off" }).where(eq(vm.id, a.id));
    await sweepOrg(o);
    assert.ok((await db.select().from(problem).where(eq(problem.organizationId, o))).filter((x) => x.kind === "docker_egress_unlocked").every((x) => x.state === "resolved"));
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, a.id));
    // The host answers again: locked, the mark gone, the Problem resolved.
    assert.equal(await p.ensureDockerEgressLocked((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!), "locked");
    const locked = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
    assert.equal(locked.docker!.egressPendingSince, undefined);
    await sweepOrg(o);
    const after = await db.select().from(problem).where(eq(problem.organizationId, o));
    assert.ok(after.filter((x) => x.kind === "docker_egress_unlocked").every((x) => x.state === "resolved"));
  });

  await check("N3: a failed lock on a row in error stops its container too, keeping its status and message", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    // A first boot that failed: in error, its container still running with `outside`.
    await db.update(vm).set({ status: "error", errorMessage: "The role failed." }).where(eq(vm.id, a.id));
    fake.fail = "network disconnect";
    const r = await p.ensureDockerEgressLocked((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!);
    fake.fail = null;
    assert.equal(r, "stopped");
    assert.equal(fake.boxes.get(a.docker!.container)!.state, "exited");
    const after = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
    assert.equal(after.status, "error");
    assert.equal(after.errorMessage, "The role failed.");
  });

  await check("a failed lock on a row read before it changed (/ready's) or in starting marks it in error once stopped", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    for (const status of ["initializing", "starting"] as const) {
      const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
      await db.update(vm).set({ status }).where(eq(vm.id, a.id));
      const row = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
      // /ready writes running after its read; failClosed gets the row as read.
      await db.update(vm).set({ status: status === "initializing" ? "running" : status }).where(eq(vm.id, a.id));
      fake.fail = "network disconnect";
      const stopped = await p.failClosedDockerEgress(row).finally(() => (fake.fail = null));
      assert.equal(stopped, true);
      const after = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
      assert.equal(after.status, "error", status);
      assert.ok(after.errorMessage);
      assert.equal(fake.boxes.get(a.docker!.container)!.state, "exited");
    }
  });

  await check("review 898 (4): a person's stop meanwhile keeps its off; the caller's copy does not decide", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, a.id));
    const read = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
    await db.update(vm).set({ status: "off" }).where(eq(vm.id, a.id)); // someone pressed Stop
    fake.fail = "network disconnect";
    const stopped = await p.failClosedDockerEgress(read).finally(() => (fake.fail = null));
    assert.equal(stopped, true);
    const after = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
    assert.equal(after.status, "off");
    assert.equal(after.errorMessage, null);
  });

  await check("a container found gone: a person's off and an earlier error are kept", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, a.id));
    const read = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
    await db.update(vm).set({ status: "off" }).where(eq(vm.id, a.id)); // someone pressed Stop
    fake.boxes.delete(a.docker!.container);
    fake.fail = "network disconnect";
    const r = await p.ensureDockerEgressLocked(read).finally(() => (fake.fail = null));
    assert.equal(r, "gone");
    const after = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
    assert.equal(after.status, "off");
    assert.equal(after.docker!.egressLocked, true);
    // An earlier error keeps its reason.
    const b = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    await db.update(vm).set({ status: "error", errorMessage: "It did not finish setting up." }).where(eq(vm.id, b.id));
    fake.boxes.delete(b.docker!.container);
    fake.fail = "network disconnect";
    await p.ensureDockerEgressLocked((await db.query.vm.findFirst({ where: eq(vm.id, b.id) }))!).finally(() => (fake.fail = null));
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, b.id) }))!.errorMessage, "It did not finish setting up.");
  });

  await check("review 898 (5, 1): why a lock is pending, and /ready's path records it", async () => {
    const { problemText } = await import("@/app/(problems)/lib/problem-rules");
    const o = await freshOrg();
    const h = await readyHost(o);
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, a.id));
    // The host answers, but neither the disconnect nor the stop take.
    const real = fake.run.bind(fake);
    fake.run = (args, stdin) => (args.join(" ").startsWith("network disconnect") || args[0] === "stop" ? fake.no("injected failure") : real(args, stdin));
    try {
      assert.equal(await p.ensureDockerEgressLocked((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!), "pending");
    } finally {
      fake.run = real;
    }
    const row = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
    assert.equal(row.docker!.egressPendingWhy, "stop_failed");
    const t = problemText({ kind: "docker_egress_unlocked", vmId: a.id, target: "egress", reason: "stop_failed", severity: "err", detail: {} });
    assert.match(t.text, /would not stop it/);
    assert.equal(t.fix?.href, `/dashboard/agents/${a.id}`);
    // /ready's path: the host does not answer at all.
    await db.update(vm).set({ docker: sql`${vm.docker} - 'egressPendingSince' - 'egressPendingWhy'` }).where(eq(vm.id, a.id));
    fake.fail = "";
    await p.noteEgressNotLocked((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!).finally(() => (fake.fail = null));
    const after = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
    assert.ok(after.docker!.egressPendingSince);
    assert.equal(after.docker!.egressPendingWhy, "unreachable");
  });

  await check("the periodic sync takes hosts with boxes or public names, and only those", async () => {
    const fp = await import("./front-proxy.server");
    const o = await freshOrg();
    const empty = await readyHost(o);
    const before = fake.calls.length;
    const r = await fp.syncAllFrontProxies();
    assert.ok(r.synced >= 1, JSON.stringify(r));
    // The empty host was not among them: its id appears in no row, and it is set to nothing.
    const [row] = await db.select().from(dockerHost).where(eq(dockerHost.id, empty));
    assert.equal(row.publicNames ?? null, null);
    assert.ok(fake.calls.length > before);
  });

  await check("N3: a row left in deleting for good is swept; a fresh one is not", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    await db.update(vm).set({ status: "deleting" }).where(eq(vm.id, a.id));
    assert.equal(await p.ensureDockerEgressLocked((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!), null);
    await db.update(vm).set({ updatedAt: new Date(Date.now() - 2 * 60 * 60_000) }).where(eq(vm.id, a.id));
    assert.equal(await p.ensureDockerEgressLocked((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!), "locked");
    assert.ok(!fake.boxes.get(a.docker!.container)!.networks.has(a.docker!.outsideNetwork));
  });

  await check("N4: a memory change keeps what was written meanwhile (firstBootFailed, the lock)", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    const stale = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
    await db.update(vm).set({ docker: sql`${vm.docker} || '{"firstBootFailed": true, "egressLocked": true}'::jsonb` }).where(eq(vm.id, a.id));
    await p.setDockerBoxMemory(stale, 16);
    const after = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
    assert.equal(after.docker!.memoryMb, 16384);
    assert.equal(after.docker!.firstBootFailed, true);
    assert.equal(after.docker!.egressLocked, true);
  });

  await check("N6: a host is forgotten only after several failed tries, and each agent's delete is an event", async () => {
    const hosts = await import("./docker-hosts.server");
    const { event } = await import("@/lib/db/schema/events");
    hosts.HOST_GONE_TRIES.tries = 3;
    hosts.HOST_GONE_TRIES.intervalMs = 10;
    const o = await freshOrg();
    const h = await readyHost(o);
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    // Down for one try, then answers: not gone.
    let calls = 0;
    const real = fake.run.bind(fake);
    fake.run = (args, stdin) => (args[0] === "version" && calls++ === 0 ? fake.no("connection refused") : real(args, stdin));
    await assert.rejects(() => removeDockerHost(o, h, { forgetBoxes: true }), /still answers/);
    fake.run = real;
    fake.fail = "version";
    try {
      await removeDockerHost(o, h, { forgetBoxes: true });
    } finally {
      fake.fail = null;
    }
    const events = await db.select().from(event).where(eq(event.organizationId, o));
    assert.ok(events.some((e) => e.type === "vm.delete" && (e.payload as { vmId?: string }).vmId === a.id), JSON.stringify(events.map((e) => e.type)));
  });

  await check("N7: a container gone in its first boot closes it out; a host with no recorded CPUs is read", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    // A host checked before the CPU count was recorded, with 4 CPUs: a 16 GB agent gets 4, not 8.
    await db.update(dockerHost).set({ lastCheck: { ok: true, problem: null, serverVersion: "29.1.3", composeVersion: "2.40.3", arch: "x86_64", os: "Ubuntu", rootless: false, freeSubnetPairs: 120, ms: 1 } }).where(eq(dockerHost.id, h));
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h, size: "large" });
    const create = fake.calls.findLast((c) => c[0] === "create" && c.includes(a.docker!.container))!;
    assert.equal(create[create.indexOf("--cpus") + 1], "4");
    const host = (await db.select().from(dockerHost).where(eq(dockerHost.id, h)))[0];
    assert.equal(host.lastCheck?.cpus, 4);
    // Gone in its first boot, past the limit: error, recorded as locked, no retry.
    fake.boxes.delete(a.docker!.container);
    await db.update(vm).set({ createdAt: new Date(Date.now() - 2 * 60 * 60_000) }).where(eq(vm.id, a.id));
    assert.equal(await p.ensureDockerEgressLocked((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!), "gone");
    const after = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
    assert.equal(after.status, "error");
    assert.equal(after.docker!.egressLocked, true);
    assert.equal(await p.ensureDockerEgressLocked(after), null);
  });

  await check("names: from the host's setting, .internal with no public address, VM_DOMAIN_SUFFIX not needed", async () => {
    const saved = process.env.VM_DOMAIN_SUFFIX;
    delete process.env.VM_DOMAIN_SUFFIX;
    try {
      const o = await freshOrg();
      const h = await readyHost(o);
      const none = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
      assert.equal(none.domainSuffix, "internal");
      const o2 = await freshOrg();
      const h2 = await readyHost(o2);
      await db.update(dockerHost).set({ publicNames: { mode: "sslip", ip: "203.0.113.7" } }).where(eq(dockerHost.id, h2));
      const named = await p.provisionDockerAgent({ organizationId: o2, name: slug(), hostId: h2 });
      assert.equal(named.domainSuffix, "203-0-113-7.sslip.io");
      const fw = (await db.select().from(vm).where(eq(vm.organizationId, o2))).find((r) => r.role === "mitm")!;
      assert.equal(fw.domainSuffix, "203-0-113-7.sslip.io");
    } finally {
      if (saved === undefined) delete process.env.VM_DOMAIN_SUFFIX;
      else process.env.VM_DOMAIN_SUFFIX = saved;
    }
  });

  await check("a handle the front proxy cannot route is refused before anything is made", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    await db.update(dockerHost).set({ publicNames: { mode: "sslip", ip: "203.0.113.7" } }).where(eq(dockerHost.id, h));
    const before = fake.calls.length;
    for (const name of ["my--bot", "bot-"]) {
      await assert.rejects(() => p.provisionDockerAgent({ organizationId: o, name, hostId: h }), /cannot be served as a web address/);
    }
    assert.equal(fake.calls.length, before, "no Docker call");
    assert.equal((await db.select().from(vm).where(eq(vm.organizationId, o))).length, 0);
  });

  await check("review 902 N1: networks are removed by any later sync, not only the one that left them", async () => {
    const fp = await import("./front-proxy.server");
    const o = await freshOrg();
    const h = await readyHost(o);
    await db.update(dockerHost).set({ publicNames: { mode: "sslip", ip: "203.0.113.7" } }).where(eq(dockerHost.id, h));
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    const nets = { agents: a.docker!.agentsNetwork, outside: a.docker!.outsideNetwork };
    await p.teardownDockerBox((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!);
    await db.delete(vm).where(eq(vm.id, a.id));
    const fw = (await db.select().from(vm).where(eq(vm.organizationId, o))).find((r) => r.role === "mitm")!;
    // Case A: the removal itself fails once (both are kept, whole).
    fake.fail = "network rm";
    await p.teardownDockerBox(fw).finally(() => (fake.fail = null));
    await db.delete(vm).where(eq(vm.id, fw.id));
    assert.ok(fake.nets.has(nets.agents) && fake.nets.has(nets.outside), "kept after the failed removal");
    // The next sync, which leaves nothing (the proxy is long off them), removes them.
    await fp.syncFrontProxyRoutes(h);
    assert.ok(!fake.nets.has(nets.agents) && !fake.nets.has(nets.outside), "removed by a later sync");
  });

  await check("review 902 N1: a firewall's row still there during its own sync: the next sync removes the networks", async () => {
    const fp = await import("./front-proxy.server");
    const o = await freshOrg();
    const h = await readyHost(o);
    await db.update(dockerHost).set({ publicNames: { mode: "sslip", ip: "203.0.113.7" } }).where(eq(dockerHost.id, h));
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    const nets = { agents: a.docker!.agentsNetwork, outside: a.docker!.outsideNetwork };
    await p.teardownDockerBox((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!);
    await db.delete(vm).where(eq(vm.id, a.id));
    const fw = (await db.select().from(vm).where(eq(vm.organizationId, o))).find((r) => r.role === "mitm")!;
    // The firewall's container goes, a sync runs while its row is still there: the networks stay.
    fake.boxes.delete(fw.docker!.container);
    await fp.syncFrontProxyRoutes(h);
    assert.ok(fake.nets.has(nets.agents), "kept while the firewall's row is there");
    await db.delete(vm).where(eq(vm.id, fw.id));
    await fp.syncFrontProxyRoutes(h);
    assert.ok(!fake.nets.has(nets.agents) && !fake.nets.has(nets.outside), "removed once the row is gone");
  });

  await check("a firewall create reusing left-behind networks is not raced by a sync's cleanup", async () => {
    const fp = await import("./front-proxy.server");
    const o = await freshOrg();
    const h = await readyHost(o);
    await db.update(dockerHost).set({ publicNames: { mode: "sslip", ip: "203.0.113.7" } }).where(eq(dockerHost.id, h));
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    const old = (await db.select().from(vm).where(eq(vm.organizationId, o))).find((r) => r.role === "mitm")!.docker!.subnets!;
    const nets = { agents: a.docker!.agentsNetwork, outside: a.docker!.outsideNetwork };
    // Every box and row gone, the pair left behind (as after a failed teardown).
    for (const [n, x] of fake.boxes) if (x.labels[LABEL.org] === o) fake.boxes.delete(n);
    await db.delete(vm).where(eq(vm.organizationId, o));
    assert.ok(fake.nets.has(nets.agents));
    // A create and a sync at once: the create's claim and the sync take turns in the host's queue.
    const [b] = await Promise.all([p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h }), fp.syncFrontProxyRoutes(h)]);
    const fw = (await db.select().from(vm).where(eq(vm.organizationId, o))).find((r) => r.role === "mitm")!;
    assert.deepEqual(fw.docker!.subnets, old, "the old pair reused");
    assert.ok(fake.nets.has(nets.agents) && fake.nets.has(nets.outside), "the pair kept");
    assert.ok(fake.boxes.get(b.docker!.container), "the agent made");
  });

  await check("review 902 N2: a person's stop ends off with no error, though a failed lock marked it meanwhile", async () => {
    const { runPauseVm } = await import("../pause.server");
    const o = await freshOrg();
    const h = await readyHost(o);
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    await db.update(vm).set({ status: "running", docker: sql`${vm.docker} || '{"egressLocked": true}'::jsonb` }).where(eq(vm.id, a.id));
    const { EGRESS_LOCK_FAILED } = await import("./docker-box");
    const stopWhile = async (id: string, meanwhile: Record<string, unknown>) => {
      // Written, and awaited, while the person's `docker stop` runs.
      const real = fake.run.bind(fake);
      fake.run = ((args: string[], stdin?: string | Buffer) =>
        args[0] === "stop" ? db.update(vm).set(meanwhile).where(eq(vm.id, id)).then(() => real(args, stdin)) : real(args, stdin)) as typeof fake.run;
      try {
        await runPauseVm(o, { userId: "u", memberRole: "owner", stopReason: { kind: "person", layer: "server", at: new Date().toISOString() } as never }, { id });
      } finally {
        fake.run = real;
      }
      return (await db.query.vm.findFirst({ where: eq(vm.id, id) }))!;
    };
    // The sweep's failed lock lands while it runs: off, and that lock's message goes.
    let after = await stopWhile(a.id, { status: "error", errorMessage: EGRESS_LOCK_FAILED });
    assert.equal(after.status, "off");
    assert.equal(after.errorMessage, null);
    // Another error meanwhile keeps its reason; a delete meanwhile keeps its `deleting`.
    await db.update(vm).set({ status: "running", errorMessage: null }).where(eq(vm.id, a.id));
    after = await stopWhile(a.id, { status: "error", errorMessage: "Its container is gone from its Docker host. Delete it and create it again." });
    assert.equal(after.status, "off");
    assert.equal(after.errorMessage, "Its container is gone from its Docker host. Delete it and create it again.");
    await db.update(vm).set({ status: "running", errorMessage: null }).where(eq(vm.id, a.id));
    after = await stopWhile(a.id, { status: "deleting" });
    assert.equal(after.status, "deleting");
  });

  await check("review 902 N3, N4: the name sandbox, and a name whose widget address is too long, are refused", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    const long = "a".repeat(60);
    await db.update(dockerHost).set({ publicNames: { mode: "domain", domain: `${long}.${long}.${long}.example.com` } }).where(eq(dockerHost.id, h));
    const before = fake.calls.length;
    await assert.rejects(() => p.provisionDockerAgent({ organizationId: o, name: "sandbox", hostId: h }), /widget site on a Docker host/);
    // The domain is 194 characters: "<name>." fits in the 59 left for a name of 52 (247 in all), but
    // "sandbox.<name>." does not (255).
    await assert.rejects(() => p.provisionDockerAgent({ organizationId: o, name: "b".repeat(52), hostId: h }), /widget site's address/);
    assert.equal(fake.calls.length, before, "no Docker call");
    assert.equal((await db.select().from(vm).where(eq(vm.organizationId, o))).length, 0);
  });

  await check("review 902 N5: a container gone after /ready gets the after-setup wording from the row's own status", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    const copy = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!; // read while initializing
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, a.id)); // /ready wrote running
    fake.boxes.delete(a.docker!.container);
    // /ready's path: its lock and stop failed, and it notes why with its copy, still initializing.
    await p.noteEgressNotLocked(copy);
    const after = (await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!;
    assert.equal(after.status, "error");
    assert.equal(after.errorMessage, "Its container is gone from its Docker host. Delete it and create it again.");
  });

  await check("teardown with public names: the proxy leaves the agents network before the networks go", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    await db.update(dockerHost).set({ publicNames: { mode: "sslip", ip: "203.0.113.7" } }).where(eq(dockerHost.id, h));
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    const nets = { agents: a.docker!.agentsNetwork, outside: a.docker!.outsideNetwork };
    // The proxy is on the organization's agents network now.
    assert.ok([...fake.boxes.values()].some((x) => x.labels[LABEL.role] === "frontproxy" && x.networks.has(nets.agents)), "the proxy joined the agents network");
    await p.teardownDockerBox((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!);
    await db.delete(vm).where(eq(vm.id, a.id));
    const fw = (await db.select().from(vm).where(eq(vm.organizationId, o))).find((r) => r.role === "mitm")!;
    await p.teardownDockerBox(fw);
    assert.ok(!fake.nets.has(nets.agents), "agents network removed");
    assert.ok(!fake.nets.has(nets.outside), "outside network removed");
  });

  await check("a failed sync at teardown keeps both networks, whole", async () => {
    const o = await freshOrg();
    const h = await readyHost(o);
    await db.update(dockerHost).set({ publicNames: { mode: "sslip", ip: "203.0.113.7" } }).where(eq(dockerHost.id, h));
    const a = await p.provisionDockerAgent({ organizationId: o, name: slug(), hostId: h });
    const nets = { agents: a.docker!.agentsNetwork, outside: a.docker!.outsideNetwork };
    await p.teardownDockerBox((await db.query.vm.findFirst({ where: eq(vm.id, a.id) }))!);
    await db.delete(vm).where(eq(vm.id, a.id));
    const fw = (await db.select().from(vm).where(eq(vm.organizationId, o))).find((r) => r.role === "mitm")!;
    fake.fail = "ps -aq"; // the sync cannot read the host's containers; the teardown's own list works
    await p.teardownDockerBox(fw);
    fake.fail = null;
    // The proxy is still on the agents network, so Docker refuses it, and outside is kept with it.
    assert.ok(fake.nets.has(nets.agents) && fake.nets.has(nets.outside), "both kept");
    // The caller deletes the firewall's row; the next sync takes the proxy off, and then the pair goes.
    await db.delete(vm).where(eq(vm.id, fw.id));
    const fp = await import("./front-proxy.server");
    await fp.syncFrontProxyRoutes(h);
    assert.ok(!fake.nets.has(nets.agents) && !fake.nets.has(nets.outside), "removed by the next sync");
  });

  await check("an organization whose firewall is at Hetzner gets no Docker agents", async () => {
    const other = await freshOrg();
    const otherHost = await readyHost(other);
    await db.insert(vm).values({ id: cuid(), organizationId: other, name: `mitm-${cuid().slice(0, 8)}`, provider: "hetzner", status: "running", role: "mitm", ramGb: 2 });
    await assert.rejects(() => p.provisionDockerAgent({ organizationId: other, name: slug(), hostId: otherHost }), /firewall is not in Docker/);
  });

  await check("a host that has not passed its check is refused", async () => {
    const other = await freshOrg();
    const id = cuid();
    await db.insert(dockerHost).values({ id, organizationId: other, name: "New", kind: "local", createdAt: new Date(), updatedAt: new Date() });
    await assert.rejects(() => p.provisionDockerAgent({ organizationId: other, name: slug(), hostId: id }), /has not passed its check/);
  });

  await db.delete(vm).where(inArray(vm.organizationId, orgs));
  await db.delete(organization).where(inArray(organization.id, orgs));
  if (users.length) {
    const { user } = await import("@/lib/db/schema/auth");
    await db.delete(user).where(inArray(user.id, users));
  }
  if (fails) {
    console.log(`\n${fails} failed`);
    process.exit(1);
  }
  console.log("\nall passed");
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
