/**
 * The console relay's config, run in the pinned HAProxy image in front of a stand-in console, and
 * sent the requests a box could send. Text matching cannot say how HAProxy reads two Content-Type
 * headers or one with a comma (second review of PR 909); running it can. Skipped when Docker or the
 * image is not here.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as tls from "node:tls";
import { PRIVATE_CONSOLE_NAME } from "./console-ca";
import { RELAY_CONFIG_DIR, relayConfig } from "./console-private";
import { FRONT_PROXY_IMAGE } from "./front-proxy";

const docker = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8" });

function haveImage(): boolean {
  if (docker("info").status !== 0) return false;
  if (docker("image", "inspect", FRONT_PROXY_IMAGE).status === 0) return true;
  return docker("pull", "-q", FRONT_PROXY_IMAGE).status === 0;
}

/** One raw HTTP/1.1 request over TLS (headers exactly as given, duplicates kept); its status. */
function send(port: number, head: string[], body = ""): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host: "127.0.0.1", port, servername: PRIVATE_CONSOLE_NAME, rejectUnauthorized: false, ALPNProtocols: ["http/1.1"] }, () => {
      const lines = [...head, `Content-Length: ${Buffer.byteLength(body)}`, "Connection: close", "", body];
      s.write(lines.join("\r\n"));
    });
    let got = "";
    s.setEncoding("utf8");
    s.on("data", (d) => (got += d));
    s.on("error", reject);
    s.on("end", () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(got)?.[1] ?? 0)));
  });
}

const host = `Host: ${PRIVATE_CONSOLE_NAME}`;
const post = (path: string, ...headers: string[]) => [`POST ${path} HTTP/1.1`, host, ...headers];

test("the relay in the pinned HAProxy: one Content-Type, JSON only, Next's headers refused", { skip: !haveImage() }, async () => {
  const id = randomBytes(4).toString("hex");
  const dir = mkdtempSync(join(tmpdir(), "cc-relay-"));
  const net = `cc-relay-test-${id}`;
  const names = [`cc-relay-test-console-${id}`, `cc-relay-test-relay-${id}`];
  try {
    chmodSync(dir, 0o755); // the image runs haproxy as its own user
    const key = join(dir, "k.pem");
    const crt = join(dir, "c.pem");
    assert.equal(
      spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", key, "-out", crt, "-days", "1", "-subj", `/CN=${PRIVATE_CONSOLE_NAME}`]).status,
      0,
    );
    const pem = spawnSync("cat", [crt, key], { encoding: "utf8" }).stdout;
    writeFileSync(join(dir, "relay.pem"), pem, { mode: 0o644 });
    writeFileSync(join(dir, "haproxy.cfg"), relayConfig({ upstream: "console:3000", certFingerprint: "test" }), { mode: 0o644 });
    // The stand-in console: 200 for whatever reaches it.
    writeFileSync(
      join(dir, "console.cfg"),
      ["defaults", "  mode http", "  timeout connect 5s", "  timeout client 5s", "  timeout server 5s", "frontend console", "  bind :3000", "  http-request return status 200", ""].join("\n"),
      { mode: 0o644 },
    );
    assert.equal(docker("network", "create", net).status, 0);
    const up = docker("run", "-d", "--rm", "--name", names[0]!, "--network", net, "--network-alias", "console", "-v", `${dir}:/c:ro`, FRONT_PROXY_IMAGE, "haproxy", "-f", "/c/console.cfg");
    assert.equal(up.status, 0, up.stderr);
    const relay = docker(
      "run", "-d", "--rm", "--name", names[1]!, "--network", net,
      "--sysctl", "net.ipv4.ip_unprivileged_port_start=443", "--cap-drop", "ALL",
      "-p", "127.0.0.1::443", "-v", `${dir}:${RELAY_CONFIG_DIR}:ro`,
      FRONT_PROXY_IMAGE, "haproxy", "-f", `${RELAY_CONFIG_DIR}/haproxy.cfg`,
    );
    assert.equal(relay.status, 0, relay.stderr);
    const port = Number(docker("port", names[1]!, "443").stdout.trim().split(":").pop());
    // Up when a plain GET gets through.
    const get = [`GET /api/vm-agent/config HTTP/1.1`, host];
    for (let i = 0; i < 50 && (await send(port, get).catch(() => 0)) !== 200; i++) await new Promise((r) => setTimeout(r, 200));

    const cases: [string, Promise<number>, number][] = [
      // The boxes' own calls.
      ["GET config", send(port, get), 200],
      ["POST JSON", send(port, post("/api/vm-agent/ready", "Content-Type: application/json"), "{}"), 200],
      ["POST JSON with a charset (MCP)", send(port, post("/api/mcp/agent", "Content-Type: application/json; charset=utf-8"), "{}"), 200],
      // The review's three: Node keeps the first header, and a comma hides a second type.
      ["two Content-Types, multipart first", send(port, post("/api/vm-agent/x", "Content-Type: multipart/form-data; boundary=xx", "Content-Type: application/json"), "--xx--"), 400],
      ["multipart, then JSON after a comma", send(port, post("/api/vm-agent/x", "Content-Type: multipart/form-data; boundary=xx, application/json"), "--xx--"), 400],
      ["a form, then JSON after a comma", send(port, post("/api/vm-agent/x", "Content-Type: application/x-www-form-urlencoded, application/json"), "a=1"), 400],
      ["JSON, then a form after a comma", send(port, post("/api/vm-agent/x", "Content-Type: application/json, application/x-www-form-urlencoded"), "a=1"), 400],
      ["a POST with no Content-Type", send(port, post("/api/vm-agent/ready")), 400],
      ["two JSON Content-Types", send(port, post("/api/vm-agent/ready", "Content-Type: application/json", "Content-Type: application/json"), "{}"), 400],
      // Next's headers.
      ["Next-Action", send(port, post("/api/vm-agent/x", "Content-Type: application/json", "Next-Action: abc"), "{}"), 400],
      ["x-middleware-subrequest", send(port, [...get, "x-middleware-subrequest: middleware"]), 400],
      ["X-Invoke-Path", send(port, [...get, "X-Invoke-Path: /dashboard"]), 400],
      ["x-nextjs-data", send(port, [...get, "x-nextjs-data: 1"]), 400],
      ["next-resume", send(port, [...get, "next-resume: 1"]), 400],
      // Methods, paths and the name.
      ["PUT", send(port, [`PUT /api/vm-agent/config HTTP/1.1`, host]), 405],
      ["another path", send(port, [`GET /dashboard HTTP/1.1`, host]), 403],
      ["another name", send(port, [`GET /api/vm-agent/config HTTP/1.1`, "Host: example.com"]), 421],
    ];
    for (const [name, status, want] of cases) assert.equal(await status, want, name);
  } finally {
    for (const n of names) docker("rm", "-f", n);
    docker("network", "rm", net);
    rmSync(dir, { recursive: true, force: true });
  }
});
