import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Io } from "./commands.js";
import { consoleTrustCa, consoleUntrustCa, pagesCaProblem, trustLeftLines, trustedCopy } from "./console-trust.js";
import { FakeSys } from "./sys.js";

const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;

function io(): Io & { lines: string[] } {
  const lines: string[] = [];
  return { lines, out: (l) => lines.push(l), err: (l) => lines.push(l) };
}

/** A CA made by OpenSSL with these extensions, as PEM. */
function ca(ext: string): string {
  const d = mkdtempSync(join(tmpdir(), "cc-trust-"));
  try {
    writeFileSync(join(d, "ca.cnf"), `[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=test\n[v3]\n${ext}\n`);
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", join(d, "k"), "-out", join(d, "c"), "-days", "2", "-config", join(d, "ca.cnf"), "-extensions", "v3"], { stdio: "ignore" });
    return readFileSync(join(d, "c"), "utf8");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}

const NO_IP = "excluded;IP:0.0.0.0/0.0.0.0,excluded;IP:0:0:0:0:0:0:0:0/0:0:0:0:0:0:0:0";
const BC = "basicConstraints=critical,CA:true,pathlen:0\nkeyUsage=critical,keyCertSign";

/** A pages CA as the console makes it (apps/saas/app/(vm)/lib/docker/console-ca.ts): a certificate, no key. */
const CONSOLE_MADE = `-----BEGIN CERTIFICATE-----
MIICZTCCAgygAwIBAgIQFA3x4qpJ6p/Mt5RsfMSFOjAKBggqhkjOPQQDAjBpMUUw
QwYDVQQDDDxDb250cm9sQ2xhdyBhZ2VudHMnIHBhZ2VzIG9uIHRoaXMgbWFjaGlu
ZSAoKi5sb2NhbGhvc3Qgb25seSkxIDAeBgNVBAoTF0NvbnRyb2xDbGF3IHNlbGYt
aG9zdGVkMB4XDTI2MTIwNTAwMjA1NloXDTQ2MTEzMDAxMjA1NlowaTFFMEMGA1UE
Aww8Q29udHJvbENsYXcgYWdlbnRzJyBwYWdlcyBvbiB0aGlzIG1hY2hpbmUgKCou
bG9jYWxob3N0IG9ubHkpMSAwHgYDVQQKExdDb250cm9sQ2xhdyBzZWxmLWhvc3Rl
ZDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABIh622GQ0TU6/4jeUMihPg5pNLNe
jgKAkCSVHmcce/C1d2Me4WEtwgM8yayrPUEWZKt6r+DSmG/HWBdruOmP65qjgZUw
gZIwEgYDVR0TAQH/BAgwBgEB/wIBADAOBgNVHQ8BAf8EBAMCAQYwHQYDVR0OBBYE
FHx/xvhHda0cu+vHx5cEYwbHh2h4ME0GA1UdHgEB/wRDMEGgDTALgglsb2NhbGhv
c3ShMDAKhwgAAAAAAAAAADAihyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAADAKBggqhkjOPQQDAgNHADBEAiBXSZMmch/3GGbLCW5xZf8e8s4C1K53OYc2
Ts0WRMUsrAIgYTYcKTC00awIILYd0uPIsWnDjiruAHXSvCmWLMRB3+k=
-----END CERTIFICATE-----
`;

// The bytes the old check searched for, inside another extension of a CA with no constraint at all
// (review of PR 909, finding 2): the extension's OID and "critical", the permitted dNSName, both ranges.
const DECOY = Buffer.concat([
  Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x1e, 0x01, 0x01, 0xff, 0x04, 0x00]),
  Buffer.from([0xa0, 0x0d, 0x30, 0x0b, 0x82, 0x09]),
  Buffer.from("localhost"),
  Buffer.from([0x87, 0x08]),
  Buffer.alloc(8),
  Buffer.from([0x87, 0x20]),
  Buffer.alloc(32),
]).toString("hex");

test("trust-ca: a CA the console makes is taken; one that only carries the bytes is not", { skip: !hasOpenssl }, () => {
  assert.equal(pagesCaProblem(CONSOLE_MADE), null);
  assert.match(pagesCaProblem(ca(`${BC}\n1.2.3.4=DER:${DECOY}`))!, /no name constraints/);
  // The decoy beside real constraints that permit something else: still refused.
  assert.match(pagesCaProblem(ca(`${BC}\nnameConstraints=critical,permitted;DNS:example.com,${NO_IP}\n1.2.3.4=DER:${DECOY}`))!, /not limited/);
  // Two certificates in one file.
  const one = ca(`${BC}\nnameConstraints=critical,permitted;DNS:localhost,${NO_IP}`);
  assert.match(pagesCaProblem(one + one)!, /not one certificate/);
});

test("trust-ca: only a CA limited to localhost and no address is taken", { skip: !hasOpenssl }, () => {
  assert.equal(pagesCaProblem(ca(`${BC}\nnameConstraints=critical,permitted;DNS:localhost,${NO_IP}`)), null);
  assert.match(pagesCaProblem(ca(BC))!, /no name constraints/);
  assert.match(pagesCaProblem(ca(`${BC}\nnameConstraints=permitted;DNS:localhost,${NO_IP}`))!, /not marked critical/);
  assert.match(pagesCaProblem(ca(`${BC}\nnameConstraints=critical,permitted;DNS:example.com,${NO_IP}`))!, /not limited to names under localhost/);
  assert.match(pagesCaProblem(ca(`${BC}\nnameConstraints=critical,permitted;DNS:localhost,permitted;DNS:example.com,${NO_IP}`))!, /not limited/);
  assert.match(pagesCaProblem(ca(`${BC}\nnameConstraints=critical,permitted;DNS:localhost`))!, /does not exclude every IP/);
  assert.match(pagesCaProblem(ca("basicConstraints=critical,CA:false"))!, /not a certificate authority/);
  assert.match(pagesCaProblem("nonsense")!, /not a certificate/);
});

const HOME = "/Users/me";
const COMPOSE = `docker compose -p controlclaw-console --project-directory ${HOME}/.config/controlclaw/console`;

function mac(caPem: string, outsideAccepted: boolean): FakeSys {
  const sys = new FakeSys();
  sys.euid = 501;
  sys.env = { HOME };
  sys.write(`${HOME}/.config/controlclaw/console/console.json`, JSON.stringify({ version: 1, at: "x", image: "i", port: 3000, listen: "127.0.0.1", installId: "cc-1" }));
  sys.on(`${COMPOSE}`, { stdout: "" });
  sys.on("cat /data/ca/pages-ca.pem", { stdout: caPem });
  sys.on("trust-check.localhost", { stdout: "-----BEGIN CERTIFICATE-----\ninside\n" });
  sys.on("trust-check.controlclaw.example", { stdout: "-----BEGIN CERTIFICATE-----\noutside\n" });
  sys.on("security verify-cert -c", { code: 0 });
  sys.on("-s trust-check.controlclaw.example", { code: outsideAccepted ? 0 : 1 });
  sys.on("dscacheutil", { stdout: "name: trust-check.localhost\nip_address: 127.0.0.1\n" });
  return sys;
}

test("trust-ca on macOS: added to the login keychain, the outside name checked refused", { skip: !hasOpenssl }, async () => {
  const pem = ca(`${BC}\nnameConstraints=critical,permitted;DNS:localhost,${NO_IP}`);
  const sys = mac(pem, false);
  const o = io();
  assert.equal(await consoleTrustCa(sys, o, "darwin"), 0);
  const ran = sys.calls.map((c) => c.argv.join(" "));
  assert.ok(ran.some((l) => l.startsWith(`security add-trusted-cert -r trustRoot -p ssl -k ${HOME}/Library/Keychains/login.keychain-db`)));
  assert.ok(ran.some((l) => l.includes("security verify-cert") && l.includes("-s trust-check.controlclaw.example")));
  assert.ok(!ran.some((l) => l.includes("delete-certificate")));
  // The key is never read: the test certificates are signed in the console's container.
  assert.ok(!ran.some((l) => l.includes("cat /data/ca/pages-ca.key")));
  assert.equal(sys.read(trustedCopy(sys)), pem);
  assert.match(o.lines.join("\n"), /refuses a certificate this CA signed for trust-check\.controlclaw\.example/);
  // Purged later: the owner is told it is still trusted, and how to take it back.
  assert.match(trustLeftLines(sys).join("\n"), /still trusts .* controlclaw console untrust-ca/);
});

test("trust-ca on macOS: an outside name accepted takes the trust back and fails", { skip: !hasOpenssl }, async () => {
  const sys = mac(ca(`${BC}\nnameConstraints=critical,permitted;DNS:localhost,${NO_IP}`), true);
  const o = io();
  assert.equal(await consoleTrustCa(sys, o, "darwin"), 1);
  const ran = sys.calls.map((c) => c.argv.join(" "));
  assert.ok(ran.some((l) => l.startsWith("security remove-trusted-cert")));
  assert.ok(ran.some((l) => l.startsWith("security delete-certificate -Z")));
  assert.match(o.lines.join("\n"), /Refused: .* The trust is taken back/);
  // Nothing is trusted: no copy says otherwise (a later --purge would claim it is).
  assert.equal(sys.read(trustedCopy(sys)), null);
  assert.deepEqual(trustLeftLines(sys), []);
});

test("trust-ca: an unconstrained CA is refused before anything is added", { skip: !hasOpenssl }, async () => {
  const sys = mac(ca(BC), false);
  const o = io();
  assert.equal(await consoleTrustCa(sys, o, "darwin"), 1);
  assert.ok(!sys.calls.some((c) => c.argv.join(" ").includes("add-trusted-cert")));
  assert.match(o.lines.join("\n"), /Refused: .* no name constraints/);
});

test("untrust-ca on macOS removes it and the copy", { skip: !hasOpenssl }, async () => {
  const pem = ca(`${BC}\nnameConstraints=critical,permitted;DNS:localhost,${NO_IP}`);
  const sys = mac(pem, false);
  sys.write(trustedCopy(sys), pem);
  const o = io();
  assert.equal(await consoleUntrustCa(sys, o, "darwin"), 0);
  assert.ok(sys.calls.some((c) => c.argv.join(" ").startsWith("security delete-certificate -Z")));
  assert.equal(sys.read(trustedCopy(sys)), null);
  assert.deepEqual(trustLeftLines(sys), []);
});

test("trust-ca on Linux as a user: the browsers' NSS store", { skip: !hasOpenssl }, async () => {
  const pem = ca(`${BC}\nnameConstraints=critical,permitted;DNS:localhost,${NO_IP}`);
  const sys = mac(pem, false);
  sys.env = { HOME };
  sys.on("certutil -H", { code: 1 });
  const o = io();
  assert.equal(await consoleTrustCa(sys, o, "linux"), 0);
  const ran = sys.calls.map((c) => c.argv.join(" "));
  assert.ok(ran.some((l) => l.startsWith(`certutil -d sql:${HOME}/.pki/nssdb -A -t C,, -n`)));
  // A user with no store yet: the folder made first, then the store.
  const mk = ran.indexOf(`mkdir -p -m 700 ${HOME}/.pki/nssdb`);
  assert.ok(mk >= 0 && ran.indexOf(`certutil -d sql:${HOME}/.pki/nssdb -N --empty-password`) > mk);
  assert.match(o.lines.join("\n"), /Added to your browsers' store/);
});

test("sudo trust-ca on Linux: the system's store, with the console the user started", { skip: !hasOpenssl }, async () => {
  const pem = ca(`${BC}\nnameConstraints=critical,permitted;DNS:localhost,${NO_IP}`);
  const sys = new FakeSys();
  sys.euid = 0;
  sys.env = { HOME: "/root", SUDO_USER: "me" };
  sys.write("/etc/passwd", "root:x:0:0:root:/root:/bin/bash\nme:x:1000:1000::/home/me:/bin/bash\n");
  sys.write("/usr/sbin/update-ca-certificates", "");
  sys.write("/home/me/.config/controlclaw/console/console.json", JSON.stringify({ version: 1, at: "x", image: "i", port: 3000, listen: "127.0.0.1", installId: "cc-1" }));
  sys.on("cat /data/ca/pages-ca.pem", { stdout: pem });
  sys.on("trust-check.localhost", { stdout: "-----BEGIN CERTIFICATE-----\ninside\n" });
  sys.on("trust-check.controlclaw.example", { stdout: "-----BEGIN CERTIFICATE-----\noutside\n" });
  const o = io();
  assert.equal(await consoleTrustCa(sys, o, "linux"), 0, o.lines.join("\n"));
  assert.equal(sys.read("/usr/local/share/ca-certificates/controlclaw-pages-ca.crt"), pem);
  assert.ok(sys.calls.some((c) => c.argv.join(" ") === "update-ca-certificates"));
  // The copy is the user's, in their folder, so their own untrust-ca and purge find it.
  assert.equal(sys.read("/home/me/.config/controlclaw/console-pages-ca.pem"), pem);
  assert.ok(sys.calls.some((c) => c.argv.join(" ").includes("--project-directory /home/me/.config/controlclaw/console")));
});

test("sudo untrust-ca after the user's own: the system's store is still taken back", async () => {
  const sys = new FakeSys();
  sys.euid = 0;
  sys.env = { HOME: "/root", SUDO_USER: "me" };
  sys.write("/etc/passwd", "me:x:1000:1000::/home/me:/bin/bash\n");
  sys.write("/usr/local/share/ca-certificates/controlclaw-pages-ca.crt", "pem");
  const o = io();
  assert.equal(await consoleUntrustCa(sys, o, "linux"), 0);
  assert.equal(sys.read("/usr/local/share/ca-certificates/controlclaw-pages-ca.crt"), null);
  assert.ok(sys.calls.some((c) => c.argv.join(" ") === "update-ca-certificates --fresh"));
});

test("trust-ca on macOS: the inside name refused too means nothing was checked; the trust is taken back", { skip: !hasOpenssl }, async () => {
  const sys = mac(ca(`${BC}\nnameConstraints=critical,permitted;DNS:localhost,${NO_IP}`), false);
  sys.on("-s trust-check.localhost", { code: 1 });
  const o = io();
  assert.equal(await consoleTrustCa(sys, o, "darwin"), 1);
  const ran = sys.calls.map((c) => c.argv.join(" "));
  assert.ok(ran.some((l) => l.startsWith("security delete-certificate -Z")));
  assert.match(o.lines.join("\n"), /Not checked: .* The trust is taken back/);
  assert.equal(sys.read(trustedCopy(sys)), null);
});

test("sudo trust-ca on Linux: update-ca-certificates failing leaves no anchor and no copy", { skip: !hasOpenssl }, async () => {
  const pem = ca(`${BC}\nnameConstraints=critical,permitted;DNS:localhost,${NO_IP}`);
  const sys = new FakeSys();
  sys.euid = 0;
  sys.env = { HOME: "/root", SUDO_USER: "me" };
  sys.write("/etc/passwd", "me:x:1000:1000::/home/me:/bin/bash\n");
  sys.write("/usr/sbin/update-ca-certificates", "");
  sys.write("/home/me/.config/controlclaw/console/console.json", JSON.stringify({ version: 1, at: "x", image: "i", port: 3000, listen: "127.0.0.1", installId: "cc-1" }));
  sys.on("cat /data/ca/pages-ca.pem", { stdout: pem });
  sys.on("trust-check", { stdout: "-----BEGIN CERTIFICATE-----\nx\n" });
  sys.on("update-ca-certificates", { code: 1, stderr: "broken" });
  const o = io();
  assert.equal(await consoleTrustCa(sys, o, "linux"), 1);
  assert.equal(sys.read("/usr/local/share/ca-certificates/controlclaw-pages-ca.crt"), null);
  assert.equal(sys.read("/home/me/.config/controlclaw/console-pages-ca.pem"), null);
  assert.match(o.lines.join("\n"), /Nothing was added/);
});

test("trust-ca: an earlier console's CA is taken back before the new one is added", { skip: !hasOpenssl }, async () => {
  const old = ca(`${BC}\nnameConstraints=critical,permitted;DNS:localhost,${NO_IP}`);
  const now = ca(`${BC}\nnameConstraints=critical,permitted;DNS:localhost,${NO_IP}`);
  const sys = mac(now, false);
  sys.write(trustedCopy(sys), old);
  const o = io();
  assert.equal(await consoleTrustCa(sys, o, "darwin"), 0);
  const ran = sys.calls.map((c) => c.argv.join(" "));
  const removed = ran.findIndex((l) => l.startsWith("security delete-certificate -Z"));
  const added = ran.findIndex((l) => l.startsWith("security add-trusted-cert"));
  assert.ok(removed >= 0 && added > removed, "the old one goes first");
  assert.equal(sys.read(trustedCopy(sys)), now);
  assert.match(o.lines.join("\n"), /Taking back the CA of an earlier console first/);
});

/** The same certificate's block under another label. */
function relabel(pem: string, label: string): string {
  return pem.replaceAll("BEGIN CERTIFICATE", `BEGIN ${label}`).replaceAll("END CERTIFICATE", `END ${label}`);
}

test("trust-ca: a second block under another label, in either order, is refused and nothing is added", { skip: !hasOpenssl }, async () => {
  const good = ca(`${BC}\nnameConstraints=critical,permitted;DNS:localhost,${NO_IP}`);
  const evil = ca(BC);
  // The review's three files: OpenSSL checks the first, NSS installs the CERTIFICATE one, macOS the first of any label.
  for (const file of [relabel(good, "X509 CERTIFICATE") + evil, relabel(good, "TRUSTED CERTIFICATE") + evil, relabel(evil, "FOO") + good]) {
    assert.match(pagesCaProblem(file)!, /not one certificate/);
    for (const platform of ["darwin", "linux"] as const) {
      const sys = mac(file, false);
      const o = io();
      assert.equal(await consoleTrustCa(sys, o, platform), 1);
      const ran = sys.calls.map((c) => c.argv.join(" "));
      assert.ok(!ran.some((l) => l.includes("add-trusted-cert") || l.includes("certutil")));
      assert.equal(sys.read(trustedCopy(sys)), null);
    }
  }
});

test("trust-ca installs the certificate it checked, printed again, never the console's text", { skip: !hasOpenssl }, async () => {
  const good = ca(`${BC}\nnameConstraints=critical,permitted;DNS:localhost,${NO_IP}`);
  const sys = mac(`${good}some text after the block\n`, false);
  sys.env = { HOME };
  sys.on("certutil -H", { code: 1 });
  assert.equal(await consoleTrustCa(sys, io(), "linux"), 0);
  assert.equal(sys.read(trustedCopy(sys)), good);
  const add = sys.calls.map((c) => c.argv).find((a) => a[0] === "certutil" && a.includes("-A"))!;
  assert.equal(sys.read(add[add.indexOf("-i") + 1]!), good);
});
