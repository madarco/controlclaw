/**
 * DB-backed tests for a console with nothing public (docs/features/docker-agents.md, "A console with
 * nothing public"), against the fake Docker: the console in its container with no public address
 * creates the firewall and an agent on This machine with the private callback (the console relay
 * on `outside`, the callback CA, `--add-host`), `.localhost` pages with certificates from its pages
 * CA, no ACME email needed; an SSH host is refused; the relay leaves `outside` before the networks go.
 * Run: node scripts/run-tests.mjs db "app/(vm)/lib/docker/console-private"
 */
import assert from "node:assert/strict";
import { randomBytes, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { organization } from "@/lib/db/schema/auth";
import { dockerHost } from "@/lib/db/schema/docker-host";
import { vm } from "@/lib/db/schema/vm";
import { FakeDocker } from "./fake-docker.testkit";
import { LABEL, shortId } from "./docker-box";
import { PRIVATE_CONSOLE_NAME, RELAY_HOST, relayNames } from "./console-private";

process.env.SELF_HOSTED = "true";
process.env.DOCKER_BOX_IMAGE = "base";
if (!process.env.SECRETS_ENCRYPTION_KEY) process.env.SECRETS_ENCRYPTION_KEY = randomBytes(32).toString("base64");
// The console in its container, with nothing public: no callback address, no ACME email.
process.env.CC_CONSOLE_CONTAINER = "1";
process.env.CC_CONSOLE_NETWORK = "controlclaw-console";
process.env.BETTER_AUTH_URL = "http://localhost:3000";
process.env.CC_DATA_DIR = mkdtempSync(join(tmpdir(), "cc-private-"));
delete process.env.VM_CALLBACK_BASE_URL;
delete process.env.NEXT_PUBLIC_APP_URL;
delete process.env.ACME_EMAIL;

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

const orgs: string[] = [];
async function freshOrg(): Promise<string> {
  const id = `prv-${cuid()}`;
  await db.insert(organization).values({ id, name: `Private ${id.slice(-6)}`, slug: id, createdAt: new Date() });
  orgs.push(id);
  return id;
}
async function host(org: string, kind: "local" | "ssh", mode: "local" | null): Promise<string> {
  const id = cuid();
  const now = new Date();
  await db.insert(dockerHost).values({
    id, organizationId: org, name: kind === "local" ? "This machine" : "Server", kind, createdAt: now, updatedAt: now,
    ...(kind === "ssh" ? { address: "198.51.100.9", port: 22, sshUser: "controlclaw" } : {}),
    publicNames: mode ? { mode } : null,
    lastCheck: { ok: true, problem: null, serverVersion: "29.1.3", composeVersion: "2.40.3", arch: "x86_64", os: "Ubuntu", rootless: false, freeSubnetPairs: 120, ms: 1 },
    lastCheckedAt: now,
  });
  return id;
}
const slug = () => `pv${cuid().slice(0, 10).toLowerCase()}`;
/** The JSON vars a box was given, from the first-boot files the fake kept. */
function varsOf(files: string): Record<string, string> {
  const m = /\{"ssh_debug"[^\n]*?\}(?=\s|\0|$)/.exec(files.replace(/\0+/g, "\n"));
  assert.ok(m, "no vars file");
  return JSON.parse(m[0]);
}

async function main() {
  const p = await import("./docker-provision.server");
  const fake = new FakeDocker();
  const hosts = await import("./docker-hosts.server");
  hosts.dockerConnect.connect = async () => fake.target();
  const { installId } = await import("@/app/(vm)/lib/cloud-setup.server");
  const install = await installId();
  const relay = relayNames(shortId(install)).container;
  console.log("A console with nothing public");

  const org = await freshOrg();
  const local = await host(org, "local", "local");
  const name = slug();
  let agentId = "";

  await check("the first agent: the private callback through the relay, .localhost pages, no ACME email", async () => {
    const created = await p.provisionDockerAgent({ organizationId: org, name, hostId: local });
    agentId = created.id;
    const fw = (await db.query.vm.findFirst({ where: and(eq(vm.organizationId, org), eq(vm.role, "mitm")) }))!;
    const relayIp = fw.docker!.subnets!.outside.replace(/\.0\/24$/, `.${RELAY_HOST}`);
    // The relay: this console's, on its network and on the organization's outside at its address.
    const r = fake.boxes.get(relay)!;
    assert.ok(r, "no relay");
    assert.equal(r.state, "running");
    assert.equal(r.labels[LABEL.role], "consolerelay");
    assert.equal(r.labels[LABEL.install], install);
    assert.ok(r.networks.has("controlclaw-console"));
    assert.equal(r.networks.get(fw.docker!.outsideNetwork), relayIp);
    // It publishes nothing, binds 443 with no capability.
    const made = fake.calls.find((c) => c[0] === "create" && c.includes(relay))!;
    assert.ok(!made.includes("--publish"));
    assert.ok(made.includes("net.ipv4.ip_unprivileged_port_start=443"));
    assert.ok(made.includes("ALL") && made[made.indexOf("ALL") - 1] === "--cap-drop");
    // Its config: the one name, the boxes' paths only; its key the haproxy user's alone.
    const cfg = r.fs.get("/var/lib/haproxy/haproxy.cfg")!;
    assert.match(cfg, new RegExp(`req.hdr\\(host\\),field\\(1,:\\) -i ${PRIVATE_CONSOLE_NAME.replaceAll(".", "\\.")}`));
    assert.match(cfg, /path_beg \/api\/vm-agent\/ \/api\/internal\/ready-pool\/ \} \|\| \{ path \/api\/mcp\/agent \}/);
    assert.match(cfg, /server console console:3000/);
    assert.equal(r.owners?.get("/var/lib/haproxy/relay.pem"), "600 99:99");
    const leaf = new X509Certificate(r.fs.get("/var/lib/haproxy/relay.pem")!.split("-----BEGIN PRIVATE KEY-----")[0]);
    assert.equal(leaf.subjectAltName, `DNS:${PRIVATE_CONSOLE_NAME}`);
    // The firewall: called back on the private name, given the CAs, the relay and the browser's origin.
    const fwBox = fake.boxes.get(fw.docker!.container)!;
    const fv = varsOf(fwBox.files);
    assert.equal(fv.controlclaw_url, `https://${PRIVATE_CONSOLE_NAME}`);
    assert.equal(fv.cc_console_relay_ip, relayIp);
    assert.equal(fv.cc_console_browser_origin, "http://localhost:3000");
    assert.match(fv.cc_console_ca_pem, /BEGIN CERTIFICATE/);
    assert.match(fv.cc_console_pages_ca_pem, /BEGIN CERTIFICATE/);
    assert.equal(fv.caddy_acme_email, undefined);
    assert.ok(new X509Certificate(fv.cc_tls_cert_pem).subjectAltName!.includes(`DNS:${fw.name}.localhost`));
    const fwCreate = fake.calls.find((c) => c[0] === "create" && c.includes(fw.docker!.container))!;
    assert.equal(fwCreate[fwCreate.indexOf("--add-host") + 1], `${PRIVATE_CONSOLE_NAME}:${relayIp}`);
    // The progress reports before the role runs: the CA file and a reporter that checks against it.
    assert.ok(fwBox.files.includes("644 0:0 etc/controlclaw/console-ca.pem"));
    assert.match(fwBox.files, /ssl\.create_default_context\(cafile="\/etc\/controlclaw\/console-ca\.pem"\)/);
    // The agent: the same, its pages at <name>.localhost and sandbox.<name>.localhost.
    const agentBox = fake.boxes.get(created.docker!.container)!;
    const av = varsOf(agentBox.files);
    assert.equal(av.config_api_url, `https://${PRIVATE_CONSOLE_NAME}/api/vm-agent/config`);
    assert.equal(av.vm_hostname, `${name}.localhost`);
    assert.equal(new X509Certificate(av.cc_tls_cert_pem).subjectAltName, `DNS:${name}.localhost, DNS:sandbox.${name}.localhost`);
    assert.ok(!JSON.stringify(av).includes("PRIVATE KEY") || av.cc_tls_key_pem.includes("PRIVATE KEY"));
    const agentCreate = fake.calls.find((c) => c[0] === "create" && c.includes(created.docker!.container))!;
    assert.equal(agentCreate[agentCreate.indexOf("--add-host") + 1], `${PRIVATE_CONSOLE_NAME}:${relayIp}`);
    // The rows say so.
    const row = (await db.query.vm.findFirst({ where: eq(vm.id, created.id) }))!;
    assert.equal(row.docker!.privateCallback, true);
    assert.ok(Date.parse(row.docker!.pagesCertNotAfter!) > Date.now() + 390 * 86_400_000);
    assert.equal(fw.docker!.privateCallback, true);
    // The CAs' keys stay in the data volume, owner only.
    const dir = join(process.env.CC_DATA_DIR!, "ca");
    for (const f of ["callback-ca.key", "pages-ca.key", "relay.key"]) assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600, f);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.ok(!JSON.stringify(fv).includes(readFileSync(join(dir, "callback-ca.key"), "utf8").trim().split("\n")[1]), "the CA's key is never given out");
  });

  await check("the firewall's row says private from its insert, so a create that reads it meanwhile agrees", async () => {
    const org4 = await freshOrg();
    const h4 = await host(org4, "local", "local");
    // What another create reads while this firewall is being made: its row, at its container's create.
    let seen: boolean | undefined | null = null;
    const run = fake.run.bind(fake);
    fake.run = (args, stdin) => {
      if (args[0] === "create" && args.some((x) => x.includes("-mitm-")) && seen === null) {
        seen = undefined;
        void db.query.vm
          .findFirst({ where: and(eq(vm.organizationId, org4), eq(vm.role, "mitm")) })
          .then((r) => (seen = r?.docker?.privateCallback));
      }
      return run(args, stdin);
    };
    try {
      await p.provisionDockerAgent({ organizationId: org4, name: slug(), hostId: h4 });
    } finally {
      fake.run = run;
    }
    assert.equal(seen, true);
  });

  await check("a second agent: the same relay, joined once", async () => {
    const connects = () => fake.calls.filter((c) => c[0] === "network" && c[1] === "connect" && c.includes(relay)).length;
    const before = connects();
    await p.provisionDockerAgent({ organizationId: org, name: slug(), hostId: local });
    assert.equal(connects(), before);
    assert.equal(fake.calls.filter((c) => c[0] === "create" && c.includes(relay)).length, 1);
  });

  await check("Only this machine and a public name: not changed while agents of the other kind are here", async () => {
    const hosts = await import("./docker-hosts.server");
    await assert.rejects(hosts.setDockerHostPublicNames(org, local, { mode: "domain", domain: "agents.example.com" }), /named for this machine only .* delete them first/);
    await assert.rejects(hosts.setDockerHostPublicNames(org, local, { mode: "sslip", ip: "203.0.113.7" }), /named for this machine only/);
    // No public address: allowed (it takes the front proxy away, as for any host).
    const none = await hosts.setDockerHostPublicNames(org, local, { mode: "none" });
    assert.equal(none.publicNames?.mode, "none");
    await hosts.setDockerHostPublicNames(org, local, { mode: "local" });
  });

  await check("the box image's label decides, not its version: without console-private, refused before anything is made", async () => {
    const org5 = await freshOrg();
    const h5 = await host(org5, "local", "local");
    const image = "registry.example/controlclaw-box:9.9.9";
    process.env.DOCKER_BOX_IMAGE = image;
    fake.pullable.add(image);
    try {
      await assert.rejects(p.provisionDockerAgent({ organizationId: org5, name: slug(), hostId: h5 }), /\(DOCKER_BOX_IMAGE\) does not say it can call this console back on its private name: it has no label com\.controlclaw\.features=console-private\. Build it with scripts\/box-image\/build\.sh/);
      assert.equal((await db.select().from(vm).where(eq(vm.organizationId, org5))).length, 0);
      fake.imageFeatures.set(image, "console-private");
      const made = await p.provisionDockerAgent({ organizationId: org5, name: slug(), hostId: h5 });
      assert.equal(made.docker!.privateCallback, true);
      // The organization's firewall is checked too, by the image its container was made from: a new
      // image with the label does not make an older firewall able to.
      const newer = "registry.example/controlclaw-box:9.9.10";
      fake.pullable.add(newer);
      fake.imageFeatures.set(newer, "console-private");
      fake.imageFeatures.delete(image);
      process.env.DOCKER_BOX_IMAGE = newer;
      const rows = (await db.select().from(vm).where(eq(vm.organizationId, org5))).length;
      await assert.rejects(p.provisionDockerAgent({ organizationId: org5, name: slug(), hostId: h5 }), /This organization's firewall was made from the box image registry\.example\/controlclaw-box:9\.9\.9, which cannot call this console back/);
      assert.equal((await db.select().from(vm).where(eq(vm.organizationId, org5))).length, rows);
    } finally {
      process.env.DOCKER_BOX_IMAGE = "base";
    }
  });

  await check("a server over SSH with nothing public is refused, as before", async () => {
    const org2 = await freshOrg();
    const ssh = await host(org2, "ssh", null);
    await assert.rejects(p.provisionDockerAgent({ organizationId: org2, name: slug(), hostId: ssh }), /no public address for new boxes to call back/);
    assert.equal((await db.select().from(vm).where(eq(vm.organizationId, org2))).length, 0);
  });

  await check("a firewall made with the public address: its agents keep it, and none is made once the console has none", async () => {
    const org3 = await freshOrg();
    const h3 = await host(org3, "local", null);
    process.env.VM_CALLBACK_BASE_URL = "https://console.example.test";
    process.env.ACME_EMAIL = "ops@example.test";
    try {
      const first = await p.provisionDockerAgent({ organizationId: org3, name: slug(), hostId: h3 });
      const fw = (await db.query.vm.findFirst({ where: and(eq(vm.organizationId, org3), eq(vm.role, "mitm")) }))!;
      assert.equal(fw.docker!.privateCallback, undefined);
      assert.equal(first.docker!.privateCallback, undefined);
      assert.ok(!varsOf(fake.boxes.get(first.docker!.container)!.files).cc_console_ca_pem);
    } finally {
      delete process.env.VM_CALLBACK_BASE_URL;
      delete process.env.ACME_EMAIL;
    }
    // The console lost its public address: no agent behind that firewall gets the private name.
    await assert.rejects(p.provisionDockerAgent({ organizationId: org3, name: slug(), hostId: h3 }), /made when the console had a public address/);
    assert.equal((await db.select().from(vm).where(and(eq(vm.organizationId, org3), eq(vm.role, "openclaw")))).length, 1);
  });

  await check("the last box deleted: the relay leaves outside, then the networks go", async () => {
    const rows = await db.select().from(vm).where(eq(vm.organizationId, org));
    for (const r of rows.filter((x) => x.role === "openclaw")) await p.teardownDockerBox(r);
    const fw = rows.find((x) => x.role === "mitm")!;
    await p.teardownDockerBox(fw);
    assert.ok(!fake.nets.has(fw.docker!.outsideNetwork), "outside removed");
    assert.ok(!fake.boxes.get(relay)!.networks.has(fw.docker!.outsideNetwork));
    assert.ok(fake.boxes.get(relay)!.networks.has("controlclaw-console"), "the relay stays for the next organization");
  });

  await db.delete(vm).where(inArray(vm.organizationId, orgs));
  await db.delete(dockerHost).where(inArray(dockerHost.organizationId, orgs));
  await db.delete(organization).where(inArray(organization.id, orgs));
  if (fails) {
    console.log(`${fails} failed`);
    process.exit(1);
  }
  console.log("all passed");
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
