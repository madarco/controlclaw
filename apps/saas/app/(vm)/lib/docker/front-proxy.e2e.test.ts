/**
 * The front proxy on a real Docker host (docs/plans/docker-provider.md §3.5), with two
 * organizations' stand-in agents: Caddy containers with their own names on internal networks.
 *
 * Runs only with `DOCKER_E2E_FRONT_PROXY=1` and a Docker the console can use (this machine), and
 * ports 80 and 443 free on it. Checks:
 * - TLS by SNI and HTTP by Host to the right agent, the agent's own certificate;
 * - an unknown name refused on both ports, no default backend;
 * - from one organization's network, no way to the other's agents through the proxy: not by naming
 *   them to the proxy's address there, not by routing to the proxy's front address, not by
 *   routing through it to their network;
 * - a reload while a connection is open, and requests during the reload: none dropped;
 * - a second console's proxy on the host: refused with the sentence;
 * - names `none`, and the last agent gone: the proxy, its network and volume removed.
 *
 * With `FRONT_PROXY_PUBLIC_IP=<this host's public IPv4>` the agents are named under sslip.io and get
 * Let's Encrypt staging certificates over HTTP-01 through the proxy (each through a stand-in
 * firewall, since the agents' networks have no way out).
 *
 * With `FRONT_PROXY_SSH_ADDRESS`, `FRONT_PROXY_SSH_USER` and `FRONT_PROXY_SSH_KEY_FILE` the host is
 * that server over SSH, the way the console reaches it (the key limited to `docker system
 * dial-stdio`, the host key pinned), and the test's own `docker` calls go where `DOCKER_HOST` says.
 *
 * Run: DOCKER_E2E_FRONT_PROXY=1 [FRONT_PROXY_PUBLIC_IP=1.2.3.4] node scripts/run-tests.mjs db "app/(vm)/lib/docker/front-proxy"
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect, type TLSSocket } from "node:tls";
import { eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { dockerHost } from "@/lib/db/schema/docker-host";
import { vm } from "@/lib/db/schema/vm";
import { deleteThrowawayOrg } from "@/lib/db/test-org";
import { installId } from "@/app/(vm)/lib/cloud-setup.server";
import { LABEL, MANAGED_BY, orgNetworks, shortId } from "./docker-box";
import { organization } from "@/lib/db/schema/auth";
import { frontProxyNames, OTHER_CONSOLE, proxyAddressOn, sslipSuffix } from "./front-proxy";
import { syncFrontProxyRoutes } from "./front-proxy.server";
import { scanHostKey } from "./docker-target.server";
import { encryptSecret } from "@/lib/secrets-crypto";

const CADDY = "caddy:2.10-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d";
const ALPINE = "alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f";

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

function docker(args: string[], o: { allowFail?: boolean; input?: string } = {}): string {
  const r = spawnSync("docker", args, { encoding: "utf8", input: o.input });
  if (r.status !== 0 && !o.allowFail) throw new Error(`docker ${args.slice(0, 3).join(" ")}: ${r.stderr.trim().slice(0, 300)}`);
  return (r.stdout ?? "").trim();
}

/** Where the host's published ports are reached from here. */
let TARGET = "127.0.0.1";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One HTTP request over TLS to `ip:443` with SNI `name`, on a new connection. */
function tlsGet(name: string, ip = TARGET, port = 443): Promise<{ body: string; issuer: string }> {
  return new Promise((resolve, reject) => {
    const s = connect({ host: ip, port, servername: name, rejectUnauthorized: false }, () => {
      s.write(`GET / HTTP/1.1\r\nHost: ${name}\r\nConnection: close\r\n\r\n`);
    });
    let data = "";
    s.setTimeout(10_000, () => s.destroy(new Error("timed out")));
    s.on("data", (d) => (data += d.toString()));
    let issuer = "";
    s.once("secureConnect", () => (issuer = String(s.getPeerCertificate()?.issuer?.CN ?? s.getPeerCertificate()?.issuer?.O ?? "")));
    // A close before the handshake is a refusal, not an empty answer.
    s.on("close", () => (s.authorized || issuer || data ? resolve({ body: data, issuer }) : reject(new Error("closed before the TLS handshake"))));
    s.on("error", reject);
  });
}

/** A kept-open connection that can send several requests. */
function openKeepAlive(name: string): Promise<{ s: TLSSocket; get: () => Promise<string> }> {
  return new Promise((resolve, reject) => {
    const s = connect({ host: TARGET, port: 443, servername: name, rejectUnauthorized: false }, () => {
      const get = () =>
        new Promise<string>((res, rej) => {
          let data = "";
          const on = (d: Buffer) => {
            data += d.toString();
            if (/\r\n\r\n[\s\S]*agent /.test(data)) {
              s.off("data", on);
              res(data);
            }
          };
          s.on("data", on);
          s.once("error", rej);
          s.write(`GET / HTTP/1.1\r\nHost: ${name}\r\n\r\n`);
        });
      resolve({ s, get });
    });
    s.on("error", reject);
  });
}

function httpGet(host: string, ip = TARGET): string {
  const r = spawnSync("curl", ["-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "10", "-H", `Host: ${host}`, `http://${ip}/.well-known/acme-challenge/x`], { encoding: "utf8" });
  return r.stdout.trim();
}

async function main() {
  if (process.env.DOCKER_E2E_FRONT_PROXY !== "1") {
    console.log("front proxy on Docker: skipped (set DOCKER_E2E_FRONT_PROXY=1)");
    return;
  }
  console.log("front proxy on Docker");
  const publicIp = process.env.FRONT_PROXY_PUBLIC_IP?.trim() || null;
  const install = await installId();
  const i8 = shortId(install);
  const names = frontProxyNames(i8);
  const run = cuid().slice(-6).toLowerCase();
  const own = { [LABEL.managedBy]: MANAGED_BY, [LABEL.install]: install };
  const labels = (l: Record<string, string>) => Object.entries({ ...own, ...l }).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
  const suffix = publicIp ? sslipSuffix(publicIp) : "agents.example.test";

  // Ids whose first eight characters differ: the networks are named from them (`orgNetworks`).
  const orgA = `fpa${run}${cuid().slice(0, 6)}`;
  const orgB = `fpb${run}${cuid().slice(0, 6)}`;
  for (const id of [orgA, orgB]) await db.insert(organization).values({ id, name: `Front proxy ${id}`, slug: id });
  const hostId = cuid();
  const publicNames = publicIp ? ({ mode: "sslip", ip: publicIp } as const) : ({ mode: "domain", domain: suffix } as const);
  const sshAddress = process.env.FRONT_PROXY_SSH_ADDRESS?.trim();
  if (sshAddress) {
    TARGET = publicIp ?? sshAddress;
    const key = await scanHostKey({ address: sshAddress, port: 22 });
    assert.ok(key, "the server showed no SSH key");
    const sealed = encryptSecret(readFileSync(process.env.FRONT_PROXY_SSH_KEY_FILE!, "utf8"));
    await db.insert(dockerHost).values({
      id: hostId,
      organizationId: orgA,
      name: "Test server",
      kind: "ssh",
      address: sshAddress,
      port: 22,
      sshUser: process.env.FRONT_PROXY_SSH_USER ?? "controlclaw",
      keyCiphertext: sealed.ciphertext,
      keyIv: sealed.iv,
      keyAuthTag: sealed.authTag,
      hostKey: `${key.type} ${key.key}`,
      publicNames,
    });
  } else {
    await db.insert(dockerHost).values({ id: hostId, organizationId: orgA, name: "This machine", kind: "local", publicNames });
  }

  const made = { containers: [] as string[], networks: [] as string[] };
  const nets = {
    a: { name: orgNetworks(install, orgA).agents, org: orgA, subnet: "172.31.200.0/24" },
    b: { name: orgNetworks(install, orgB).agents, org: orgB, subnet: "172.31.202.0/24" },
    out: { name: orgNetworks(install, orgA).outside, org: orgA, subnet: "172.31.204.0/24" },
  };
  const vms = {
    a: { id: `fpt-${run}-a`, org: orgA, name: `fpa${run}`, net: nets.a, ip: "172.31.200.10" },
    b: { id: `fpt-${run}-b`, org: orgB, name: `fpb${run}`, net: nets.b, ip: "172.31.202.10" },
    c: { id: `fpt-${run}-c`, org: orgA, name: `fpc${run}`, net: nets.a, ip: "172.31.200.11" },
  };
  const host = (v: { name: string }) => `${v.name}.${suffix}`;

  try {
    for (const n of [nets.a, nets.b]) {
      // As `ensureOrgNetworks` makes them.
      docker(["network", "create", "--internal", "--opt", "com.docker.network.bridge.gateway_mode_ipv4=isolated", "--ipv6=false", "--subnet", n.subnet, ...labels({ [LABEL.org]: n.org, [LABEL.role]: "network" }), n.name]);
      made.networks.push(n.name);
    }
    let proxyEnv: string[] = [];
    if (publicIp) {
      // A stand-in firewall: the agents' only way out, as an HTTP proxy for Caddy's ACME calls.
      docker(["network", "create", "--subnet", nets.out.subnet, ...labels({ [LABEL.org]: orgA, [LABEL.role]: "network" }), nets.out.name]);
      made.networks.push(nets.out.name);
      const fw = `cc-${i8}-fpt${run}-fw`;
      docker([
        "run", "-d", "--name", fw, ...labels({ [LABEL.org]: orgA, [LABEL.role]: "firewall", [LABEL.vm]: `fpt-${run}-fw-norow` }),
        "--network", nets.out.name, ALPINE, "sh", "-c",
        "apk add --no-cache tinyproxy >/dev/null && printf 'Port 8888\\nListen 0.0.0.0\\nAllow 172.31.0.0/16\\nTimeout 600\\n' > /tmp/t.conf && exec tinyproxy -d -c /tmp/t.conf",
      ]);
      made.containers.push(fw);
      docker(["network", "connect", "--ip", "172.31.200.2", nets.a.name, fw]);
      docker(["network", "connect", "--ip", "172.31.202.2", nets.b.name, fw]);
      proxyEnv = ["HTTP_PROXY=http://__FW__:8888", "HTTPS_PROXY=http://__FW__:8888"];
    }

    const startAgent = async (v: (typeof vms)["a"]) => {
      await db.insert(vm).values({ id: v.id, organizationId: v.org, name: v.name, domainSuffix: suffix, role: "openclaw", status: "running", provider: "hetzner", secured: true });
      // HTTP-01 only, so the certificate proves the :80 path through the proxy.
      const tls = publicIp
        ? "  tls {\n    issuer acme {\n      dir https://acme-staging-v02.api.letsencrypt.org/directory\n      disable_tlsalpn_challenge\n    }\n  }\n"
        : "  tls internal\n";
      const caddyfile = `${host(v)} {\n${tls}  respond "agent ${v.id}"\n}\n`;
      const c = `cc-${i8}-fpt${run}-${v.id.slice(-1)}`;
      const fwIp = v.net === nets.a ? "172.31.200.2" : "172.31.202.2";
      docker([
        "run", "-d", "--name", c, ...labels({ [LABEL.org]: v.org, [LABEL.role]: "agent", [LABEL.vm]: v.id }),
        "--network", v.net.name, "--ip", v.ip,
        ...proxyEnv.flatMap((e) => ["-e", e.replace("__FW__", fwIp)]),
        "-e", `CF=${caddyfile}`,
        "--entrypoint", "sh", CADDY, "-c", 'printf "%s" "$CF" > /etc/caddy/Caddyfile && exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile',
      ]);
      made.containers.push(c);
    };
    await startAgent(vms.a);
    await startAgent(vms.b);

    await check("the sync makes the proxy and routes both organizations' agents", async () => {
      const r = await syncFrontProxyRoutes(hostId);
      assert.equal(r.state, "running");
      assert.equal(r.routes, 2, JSON.stringify(r.skipped));
      const ips = docker(["inspect", "--format", "{{range $k, $v := .NetworkSettings.Networks}}{{$k}}={{$v.IPAddress}} {{end}}", names.container]);
      assert.match(ips, new RegExp(`${nets.a.name}=${proxyAddressOn(nets.a.subnet)!.replaceAll(".", "\\.")}`));
      assert.match(ips, new RegExp(`${nets.b.name}=${proxyAddressOn(nets.b.subnet)!.replaceAll(".", "\\.")}`));
      const caps = docker(["inspect", "--format", "{{.HostConfig.CapDrop}} {{.HostConfig.CapAdd}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.Privileged}} {{.Config.User}}", names.container]);
      assert.equal(caps, "[ALL] [] true false haproxy");
      assert.equal(docker(["exec", names.container, "cat", "/proc/sys/net/ipv4/ip_forward"]), "0");
      assert.match(docker(["exec", names.container, "grep", "Cap", "/proc/1/status"]), /CapEff:\s+0000000000000000/);
    });

    // Caddy needs a moment to have its certificate (staging: up to a couple of minutes).
    const deadline = Date.now() + (publicIp ? 240_000 : 30_000);
    for (const v of [vms.a, vms.b]) {
      while (Date.now() < deadline) {
        const r = await tlsGet(host(v)).catch(() => null);
        if (r?.body.includes(`agent ${v.id}`)) break;
        await sleep(2000);
      }
    }

    await check("443 by SNI reaches each agent, which answers with its own certificate", async () => {
      for (const v of [vms.a, vms.b]) {
        const r = await tlsGet(host(v));
        assert.match(r.body, new RegExp(`agent ${v.id}`));
        if (publicIp) assert.match(r.issuer, /STAGING|Fake|\(STAGING\)/i, `issuer ${r.issuer}`);
        else assert.match(r.issuer, /Caddy Local Authority/);
      }
    });

    if (publicIp) {
      await check("Let's Encrypt staging issued each agent's certificate over HTTP-01 through the proxy, reached on the public address", async () => {
        for (const v of [vms.a, vms.b]) {
          const r = await tlsGet(host(v), publicIp);
          assert.match(r.body, new RegExp(`agent ${v.id}`));
          const logs = spawnSync("docker", ["logs", `cc-${i8}-fpt${run}-${v.id.slice(-1)}`], { encoding: "utf8" });
          const log = `${logs.stdout}${logs.stderr}`;
          assert.match(log, /"challenge_type":"http-01"/);
          assert.doesNotMatch(log, /"challenge_type":"tls-alpn-01"/);
          assert.match(log, /certificate obtained successfully/);
        }
      });
    }

    await check("80 by Host reaches the agent (its own redirect or challenge answer), an unknown Host is a 404", async () => {
      assert.notEqual(httpGet(host(vms.a)), "404");
      assert.notEqual(httpGet(host(vms.a)), "000");
      assert.equal(httpGet(`nobody.${suffix}`), "404");
      assert.equal(httpGet("localhost"), "404");
    });

    await check("an unknown name on 443 is refused: no default backend", async () => {
      await assert.rejects(() => tlsGet(`nobody.${suffix}`));
      await assert.rejects(() => tlsGet("localhost"));
    });

    const probe = (net: string, script: string, addHost?: string) =>
      spawnSync(
        "docker",
        ["run", "--rm", "--cap-add", "NET_ADMIN", "--network", net, ...(addHost ? ["--add-host", addHost] : []), ALPINE, "sh", "-c", script],
        { encoding: "utf8", timeout: 60_000 },
      );
    const frontIp = docker(["inspect", "--format", `{{(index .NetworkSettings.Networks "${names.network}").IPAddress}}`, names.container]);

    await check("organization A's network cannot reach B's agent through the proxy", async () => {
      // Naming B's agent to the proxy's address on A's network.
      const named = probe(nets.a.name, `wget -q -T 5 -O- --no-check-certificate https://${host(vms.b)}/ && echo REACHED`, `${host(vms.b)}:${proxyAddressOn(nets.a.subnet)}`);
      assert.ok(!named.stdout.includes("REACHED") && !named.stdout.includes("agent "), `named: ${named.stdout}`);
      const plain = probe(nets.a.name, `wget -q -T 5 -O- http://${host(vms.b)}/ && echo REACHED`, `${host(vms.b)}:${proxyAddressOn(nets.a.subnet)}`);
      assert.ok(!plain.stdout.includes("REACHED"), `http: ${plain.stdout}`);
      // Routing to the proxy's front address through its address on A's network.
      const front = probe(
        nets.a.name,
        `ip route add ${frontIp}/32 via ${proxyAddressOn(nets.a.subnet)} && wget -q -T 5 -O- --no-check-certificate https://${host(vms.b)}/ && echo REACHED`,
        `${host(vms.b)}:${frontIp}`,
      );
      assert.ok(!front.stdout.includes("REACHED"), `front: ${front.stdout} ${front.stderr}`);
      // A spoofed source: an address of the front network on A's interface, the route to the
      // proxy's front address through its address on A's network (what rp_filter is there for).
      const spoof = frontIp.replace(/\.\d+$/, ".200");
      const spoofed = probe(
        nets.a.name,
        `ip addr add ${spoof}/32 dev eth0 && ip route add ${frontIp}/32 via ${proxyAddressOn(nets.a.subnet)} src ${spoof} && wget -q -T 5 -O- --no-check-certificate https://${host(vms.b)}/ && echo REACHED`,
        `${host(vms.b)}:${frontIp}`,
      );
      assert.ok(!spoofed.stdout.includes("REACHED"), `spoofed: ${spoofed.stdout} ${spoofed.stderr}`);
      assert.ok(!/RTNETLINK|Operation not permitted/.test(spoofed.stderr), `the spoofed probe did not set up: ${spoofed.stderr}`);
      // Routing to B's network through the proxy: it does not forward.
      const routed = probe(nets.a.name, `ip route add ${nets.b.subnet} via ${proxyAddressOn(nets.a.subnet)} && wget -q -T 5 -O- http://${vms.b.ip}/ && echo REACHED`);
      assert.ok(!routed.stdout.includes("REACHED"), `routed: ${routed.stdout} ${routed.stderr}`);
      // And the probe could reach its own network's proxy address at all (the checks above are not vacuous).
      const ownNet = probe(nets.a.name, `ping -c1 -W2 ${proxyAddressOn(nets.a.subnet)} >/dev/null && echo UP`);
      assert.match(ownNet.stdout, /UP/);
    });

    await check("a reload with a connection open: the connection keeps working, no request is dropped", async () => {
      const k = await openKeepAlive(host(vms.a));
      assert.match(await k.get(), new RegExp(`agent ${vms.a.id}`));
      let ok = 0;
      let bad = 0;
      let stop = false;
      const hammer = (async () => {
        while (!stop) {
          const r = await tlsGet(host(vms.b)).catch(() => null);
          if (r?.body.includes(`agent ${vms.b.id}`)) ok++;
          else bad++;
        }
      })();
      await startAgent(vms.c);
      const r = await syncFrontProxyRoutes(hostId);
      assert.equal(r.reloaded, true);
      assert.equal(r.routes, 3);
      await sleep(1500);
      stop = true;
      await hammer;
      assert.match(await k.get(), new RegExp(`agent ${vms.a.id}`), "the open connection stopped working");
      k.s.destroy();
      assert.equal(bad, 0, `${bad} of ${ok + bad} requests failed during the reload`);
      assert.ok(ok > 5, `only ${ok} requests ran`);
      console.log(`     ${ok} requests during the reload, ${bad} failed; the open connection answered after it`);
      // The new agent is served by the new worker.
      const deadline2 = Date.now() + (publicIp ? 240_000 : 30_000);
      let body = "";
      while (Date.now() < deadline2 && !body.includes(`agent ${vms.c.id}`)) {
        body = (await tlsGet(host(vms.c)).catch(() => ({ body: "" }))).body;
        if (!body.includes(`agent ${vms.c.id}`)) await sleep(2000);
      }
      assert.match(body, new RegExp(`agent ${vms.c.id}`));
    });

    await check("a proxy made with other settings (an older pin) is replaced, and serves again", async () => {
      const id = docker(["inspect", "--format", "{{.Id}}", names.container]);
      docker(["rm", "-f", names.container]);
      docker(["create", "--name", names.container, ...labels({ [LABEL.role]: "frontproxy", [LABEL.spec]: "older" }), "--network", names.network, ALPINE, "sleep", "600"]);
      const r = await syncFrontProxyRoutes(hostId);
      assert.equal(r.state, "running");
      assert.notEqual(docker(["inspect", "--format", "{{.Id}}", names.container]), id);
      assert.match(docker(["inspect", "--format", "{{.Config.Image}}", names.container]), /^haproxy:/);
      let body = "";
      for (let i = 0; i < 20 && !body.includes(`agent ${vms.a.id}`); i++) {
        body = (await tlsGet(host(vms.a)).catch(() => ({ body: "" }))).body;
        if (!body) await sleep(500);
      }
      assert.match(body, new RegExp(`agent ${vms.a.id}`));
    });

    await check("a sync with nothing changed does not reload", async () => {
      const r = await syncFrontProxyRoutes(hostId);
      assert.equal(r.reloaded, false);
    });

    await check("a box whose row is gone gets no route", async () => {
      await db.delete(vm).where(eq(vm.id, vms.c.id));
      const r = await syncFrontProxyRoutes(hostId);
      assert.equal(r.routes, 2);
      // The old worker answers until the new one has taken the sockets over: a moment.
      let still = true;
      for (let i = 0; i < 20 && still; i++) {
        still = await tlsGet(host(vms.c)).then(() => true, () => false);
        if (still) await sleep(250);
      }
      assert.equal(still, false, "the removed name still answers");
    });

    await check("a second console's proxy on the host: refused with the sentence, nothing changed", async () => {
      const other = `cc-other${run}-frontproxy`;
      docker(["create", "--name", other, "--label", `${LABEL.managedBy}=${MANAGED_BY}`, "--label", `${LABEL.install}=another-console`, "--label", `${LABEL.role}=frontproxy`, ALPINE, "true"]);
      try {
        await assert.rejects(() => syncFrontProxyRoutes(hostId), (e: Error) => e.message === OTHER_CONSOLE);
        assert.match((await tlsGet(host(vms.a))).body, new RegExp(`agent ${vms.a.id}`));
      } finally {
        docker(["rm", "-f", other], { allowFail: true });
      }
    });

    await check("names set to none: the proxy is removed with its network and volume", async () => {
      await db.update(dockerHost).set({ publicNames: { mode: "none" } }).where(eq(dockerHost.id, hostId));
      const r = await syncFrontProxyRoutes(hostId);
      assert.equal(r.state, "absent");
      assert.equal(docker(["ps", "-aq", "--filter", `name=^${names.container}$`]), "");
      assert.equal(docker(["network", "ls", "-q", "--filter", `name=^${names.network}$`]), "");
      assert.equal(docker(["volume", "ls", "-q", "--filter", `name=^${names.volume}$`]), "");
      await db.update(dockerHost).set({ publicNames: { mode: "domain", domain: "agents.example.test" } }).where(eq(dockerHost.id, hostId));
    });

    await check("the last agent gone: the sync leaves nothing of the proxy", async () => {
      await syncFrontProxyRoutes(hostId); // back, to remove it the other way
      for (const c of made.containers.splice(0)) docker(["rm", "-f", c], { allowFail: true });
      const r = await syncFrontProxyRoutes(hostId);
      assert.equal(r.state, "absent");
      assert.equal(docker(["ps", "-aq", "--filter", `label=${LABEL.install}=${install}`, "--filter", `label=${LABEL.role}=frontproxy`]), "");
      assert.equal(docker(["network", "ls", "-q", "--filter", `name=^${names.network}$`]), "");
    });
  } finally {
    for (const c of made.containers) docker(["rm", "-f", c], { allowFail: true });
    docker(["rm", "-f", names.container], { allowFail: true });
    for (const n of [...made.networks, names.network]) docker(["network", "rm", n], { allowFail: true });
    docker(["volume", "rm", names.volume], { allowFail: true });
    await deleteThrowawayOrg(orgA);
    await deleteThrowawayOrg(orgB);
  }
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
