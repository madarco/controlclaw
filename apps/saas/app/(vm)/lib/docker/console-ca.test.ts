import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as x509 from "@peculiar/x509";
import {
  CA_DAYS,
  LEAF_DAYS,
  PRIVATE_CONSOLE_NAME,
  fingerprint,
  leafDue,
  leafNamesProblem,
  makeCa,
  notAfter,
  signLeaf,
} from "./console-ca";

const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;

/** `openssl verify` of a leaf against the CA for one name: true when accepted. */
function opensslAccepts(
  caPem: string,
  leafPem: string,
  name: string,
  ip = false,
): boolean {
  const dir = mkdtempSync(join(tmpdir(), "cc-ca-"));
  writeFileSync(join(dir, "ca.pem"), caPem);
  writeFileSync(join(dir, "leaf.pem"), leafPem);
  const r = spawnSync("openssl", [
    "verify",
    "-CAfile",
    join(dir, "ca.pem"),
    ip ? "-verify_ip" : "-verify_hostname",
    name,
    join(dir, "leaf.pem"),
  ]);
  return r.status === 0;
}

test("makes CAs constrained to their one name, with no IP address", async () => {
  for (const kind of ["callback", "pages"] as const) {
    const ca = await makeCa(kind);
    const cert = new x509.X509Certificate(ca.certPem);
    const nc = cert.getExtension("2.5.29.30");
    assert.equal(nc?.critical, true);
    const bc = cert.getExtension(x509.BasicConstraintsExtension);
    assert.equal(bc?.ca, true);
    assert.equal(bc?.pathLength, 0);
    const days = (notAfter(ca.certPem).getTime() - Date.now()) / 86_400_000;
    assert.equal(Math.round(days), CA_DAYS);
    assert.ok(String(ca.keyPem).includes("BEGIN PRIVATE KEY"));
  }
});

test("signs only names under the CA's own", async () => {
  assert.equal(
    leafNamesProblem("pages", ["atlas.localhost", "sandbox.atlas.localhost"]),
    null,
  );
  assert.ok(
    String(leafNamesProblem("pages", ["atlas.example.com"])).includes(
      "not under localhost",
    ),
  );
  assert.ok(
    String(leafNamesProblem("pages", ["evillocalhost"])).includes("not under"),
  );
  assert.equal(leafNamesProblem("callback", [PRIVATE_CONSOLE_NAME]), null);
  assert.ok(
    String(leafNamesProblem("callback", ["controlclaw.internal"])).includes(
      "not under",
    ),
  );
  const ca = await makeCa("pages");
  await assert.rejects(
    signLeaf("pages", ca, ["example.com"]),
    /not under localhost/,
  );
});

test("signs a leaf for 397 days, due for renewal 90 days before its end", async () => {
  const ca = await makeCa("pages");
  const leaf = await signLeaf("pages", ca, [
    "atlas.localhost",
    "sandbox.atlas.localhost",
  ]);
  const days = (notAfter(leaf.certPem).getTime() - Date.now()) / 86_400_000;
  assert.equal(Math.round(days), LEAF_DAYS);
  assert.equal(leafDue(leaf.certPem), false);
  assert.equal(
    leafDue(leaf.certPem, Date.now() + (LEAF_DAYS - 89) * 86_400_000),
    true,
  );
  assert.equal(leafDue(null), true);
  assert.equal(leafDue("nonsense"), true);
  assert.match(
    await fingerprint(ca.certPem),
    /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/,
  );
});

test(
  "is enforced by a verifier: inside accepted, outside and addresses refused",
  { skip: !hasOpenssl },
  async () => {
    const ca = await makeCa("pages");
    const inside = await signLeaf("pages", ca, ["atlas.localhost"]);
    assert.equal(
      opensslAccepts(ca.certPem, inside.certPem, "atlas.localhost"),
      true,
    );
    // A leaf for another site made with the CA's key (as a thief would), refused by the constraint.
    const caCert = new x509.X509Certificate(ca.certPem);
    const der = x509.PemConverter.decodeFirst(ca.keyPem);
    const key = await crypto.subtle.importKey(
      "pkcs8",
      der,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    const forged = (sans: x509.JsonGeneralName[]) =>
      x509.X509CertificateGenerator.create({
        serialNumber: "01",
        subject: "CN=forged",
        issuer: caCert.subject,
        notBefore: new Date(Date.now() - 60_000),
        notAfter: new Date(Date.now() + 86_400_000),
        signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
        publicKey: keys.publicKey,
        signingKey: key,
        extensions: [
          new x509.SubjectAlternativeNameExtension(sans),
          new x509.ExtendedKeyUsageExtension([
            x509.ExtendedKeyUsage.serverAuth,
          ]),
        ],
      });
    const outside = await forged([{ type: "dns", value: "example.com" }]);
    assert.equal(
      opensslAccepts(ca.certPem, outside.toString("pem"), "example.com"),
      false,
    );
    const address = await forged([{ type: "ip", value: "127.0.0.1" }]);
    assert.equal(
      opensslAccepts(ca.certPem, address.toString("pem"), "127.0.0.1", true),
      false,
    );
    // Sanity: OpenSSL reads the CA we made.
    assert.match(
      execFileSync("openssl", ["x509", "-noout", "-ext", "nameConstraints"], {
        input: ca.certPem,
      }).toString(),
      /Permitted:\s+DNS:localhost[\s\S]*Excluded:\s+IP:0\.0\.0\.0\/0\.0\.0\.0\s+IP:(::|0(:0){7})\/(::|0(:0){7})/,
    );
  },
);

test("a leaf name is real DNS labels under the CA's name: no empty label, no leading hyphen", () => {
  for (const bad of [".localhost", "a..localhost", "-a.localhost", "a-.localhost", "A.localhost"]) {
    assert.ok(String(leafNamesProblem("pages", [bad])).includes("not under"), bad);
  }
  assert.equal(leafNamesProblem("pages", ["sandbox.atlas.localhost", "localhost"]), null);
  assert.equal(leafNamesProblem("callback", ["console.controlclaw.internal"]), null);
});
