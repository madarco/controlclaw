/**
 * The certificate authorities of a console with nothing public (docs/features/docker-agents.md, "A
 * console with nothing public"). Two, made once by the console and kept in its data volume:
 *
 * - **callback**: constrained to `console.controlclaw.internal` alone. It signs the console relay's
 *   certificate; boxes trust it for that name only (the Rust refuses it otherwise).
 * - **pages**: constrained to `localhost` and the names under it. It signs each box's certificate
 *   for its pages at `https://<name>.localhost`; the owner trusts it on this machine (`trust-ca`).
 *
 * Both exclude every IPv4 and IPv6 address. A name constraint is what makes a CA whose key sits in
 * the console's volume safe to trust: it cannot vouch for any other site. Plain data here (no
 * file, no process): the storage is in `console-ca.server.ts`.
 */
import { webcrypto } from "node:crypto";
import * as x509 from "@peculiar/x509";
import { GeneralName, GeneralSubtree, GeneralSubtrees, NameConstraints, id_ce_nameConstraints } from "@peculiar/asn1-x509";
import { AsnConvert } from "@peculiar/asn1-schema";

x509.cryptoProvider.set(webcrypto as unknown as Crypto);

/** The console's name on its private callback. `.internal` is reserved for private use: never public. */
export const PRIVATE_CONSOLE_NAME = "console.controlclaw.internal";
/** What the pages CA may sign: `localhost` and every name under it. */
export const PAGES_SUFFIX = "localhost";

export type CaKind = "callback" | "pages";

/** The one name each CA may sign for. */
export const CA_NAME: Record<CaKind, string> = { callback: PRIVATE_CONSOLE_NAME, pages: PAGES_SUFFIX };

const SUBJECT: Record<CaKind, string> = {
  callback: "CN=ControlClaw console callback (console.controlclaw.internal only),O=ControlClaw self-hosted",
  pages: "CN=ControlClaw agents' pages on this machine (*.localhost only),O=ControlClaw self-hosted",
};

const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" } as const;
const DAY = 86_400_000;
/** A CA lasts 20 years; it is never rotated by itself (a new one means every box and browser trusts again). */
export const CA_DAYS = 20 * 365;
/** A leaf lasts 397 days, the longest a browser accepts; renewed when within `RENEW_DAYS` of its end. */
export const LEAF_DAYS = 397;
export const RENEW_DAYS = 90;

export type Pem = { certPem: string; keyPem: string };

function serial(): string {
  const b = webcrypto.getRandomValues(new Uint8Array(16));
  b[0] &= 0x7f; // positive
  return Buffer.from(b).toString("hex");
}

async function keyPem(key: CryptoKey): Promise<string> {
  const der = await webcrypto.subtle.exportKey("pkcs8", key as never);
  return x509.PemConverter.encode(der, "PRIVATE KEY");
}

async function importKey(pem: string): Promise<CryptoKey> {
  const der = x509.PemConverter.decodeFirst(pem);
  return (await webcrypto.subtle.importKey("pkcs8", der, ALG, false, ["sign"])) as unknown as CryptoKey;
}

/** The name constraints extension: exactly `name` (and names under it), and no IP address at all. */
function nameConstraints(name: string): x509.Extension {
  const nc = new NameConstraints({
    permittedSubtrees: new GeneralSubtrees([new GeneralSubtree({ base: new GeneralName({ dNSName: name }) })]),
    excludedSubtrees: new GeneralSubtrees([
      new GeneralSubtree({ base: new GeneralName({ iPAddress: "0.0.0.0/0" }) }),
      new GeneralSubtree({ base: new GeneralName({ iPAddress: "::/0" }) }),
    ]),
  });
  return new x509.Extension(id_ce_nameConstraints, true, AsnConvert.serialize(nc));
}

/** A new CA of this kind, valid from an hour ago (clocks differ) for `CA_DAYS`. */
export async function makeCa(kind: CaKind, now = Date.now()): Promise<Pem> {
  const keys = (await webcrypto.subtle.generateKey(ALG, true, ["sign", "verify"])) as unknown as CryptoKeyPair;
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: serial(),
    name: SUBJECT[kind],
    notBefore: new Date(now - 3_600_000),
    notAfter: new Date(now + CA_DAYS * DAY),
    signingAlgorithm: ALG,
    keys,
    extensions: [
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
      nameConstraints(CA_NAME[kind]),
    ],
  });
  return { certPem: cert.toString("pem"), keyPem: await keyPem(keys.privateKey) };
}

/** Why `names` cannot be signed by a CA of this kind (outside its constraint); null when they can. */
export function leafNamesProblem(kind: CaKind, names: string[]): string | null {
  if (!names.length) return "no name to sign";
  const allowed = CA_NAME[kind];
  const label = "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?";
  const under = new RegExp(`^(${label}\\.)*${allowed.replaceAll(".", "\\.")}$`);
  const bad = names.find((n) => n.length > 253 || !under.test(n));
  return bad ? `${bad} is not under ${allowed}` : null;
}

/** A server certificate for `names`, signed by `ca`, for `LEAF_DAYS`. */
export async function signLeaf(kind: CaKind, ca: Pem, names: string[], now = Date.now()): Promise<Pem> {
  const problem = leafNamesProblem(kind, names);
  if (problem) throw new Error(`Cannot sign a certificate: ${problem}.`);
  const issuer = new x509.X509Certificate(ca.certPem);
  const keys = (await webcrypto.subtle.generateKey(ALG, true, ["sign", "verify"])) as unknown as CryptoKeyPair;
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: serial(),
    subject: `CN=${names[0]}`,
    issuer: issuer.subject,
    notBefore: new Date(now - 3_600_000),
    notAfter: new Date(now + LEAF_DAYS * DAY),
    signingAlgorithm: ALG,
    publicKey: keys.publicKey,
    signingKey: await importKey(ca.keyPem),
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth], false),
      new x509.SubjectAlternativeNameExtension(names.map((value) => ({ type: "dns" as const, value }))),
      await x509.AuthorityKeyIdentifierExtension.create(issuer, false),
    ],
  });
  return { certPem: cert.toString("pem"), keyPem: await keyPem(keys.privateKey) };
}

/** When a certificate ends. */
export function notAfter(certPem: string): Date {
  return new x509.X509Certificate(certPem).notAfter;
}

/** Whether a leaf is due for renewal: unreadable, or within `RENEW_DAYS` of its end. */
export function leafDue(certPem: string | null | undefined, now = Date.now()): boolean {
  if (!certPem) return true;
  try {
    return notAfter(certPem).getTime() - now < RENEW_DAYS * DAY;
  } catch {
    return true;
  }
}

/** The SHA-256 fingerprint of a certificate, colon-separated upper-case hex (what `trust-ca` prints). */
export async function fingerprint(certPem: string): Promise<string> {
  const der = new x509.X509Certificate(certPem).rawData;
  const h = Buffer.from(await webcrypto.subtle.digest("SHA-256", der));
  return [...h].map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(":");
}
