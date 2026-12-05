import { X509Certificate } from "node:crypto";
import { join } from "node:path";
import type { Io } from "./commands.js";
import { composeIn } from "./fwcontainer.js";
import { CONSOLE_PROJECT, consoleDir, loadConsole } from "./console.js";
import { stateDir } from "./state.js";
import { type Sys, type User, userByName } from "./sys.js";

/**
 * `controlclaw console trust-ca` and `untrust-ca`: this machine trusts, or stops trusting, the
 * console's pages CA, which signs the agents' `https://<agent>.localhost` pages (Agents' pages: Only
 * this machine; docs/standalone/quickstart-console.md). The CA can only sign names under
 * `localhost` and no IP address (a name constraint): `trust-ca` refuses a CA without that, and on
 * macOS checks after adding it that a certificate it signed for another name is refused, and takes
 * the trust back if it is not. Its key never leaves the console's volume: the test certificates are
 * signed inside the console's container.
 */

/** The name the CA has in the keychain and the NSS store. */
export const TRUST_NAME = "ControlClaw agents' pages (this machine)";
/**
 * Where `trust-ca` keeps a copy of the certificate it added (for `untrust-ca`): beside the console's
 * folder, not in it, so `console down --purge` leaves it for the undo.
 */
export function trustedCopy(sys: Sys): string {
  return join(stateDir(sys), "console-pages-ca.pem");
}
/**
 * Under sudo, the user who ran it: their console record and the copy `trust-ca` keeps are in their
 * own folder (`console up` runs as them), so root reads them there. Null when not under sudo.
 */
function sudoUser(sys: Sys): User | null {
  const name = sys.env.SUDO_USER;
  return sys.euid === 0 && name && name !== "root"
    ? userByName(sys, name)
    : null;
}

/** The machine as that user sees it: their HOME, so the console's folder and the copy are theirs. */
function asOwner(sys: Sys): Sys {
  const user = sudoUser(sys);
  if (!user) return sys;
  const view = Object.create(sys) as Sys;
  view.euid = user.uid;
  view.env = { ...sys.env, HOME: user.home, XDG_CONFIG_HOME: undefined };
  return view;
}

const LINUX_ANCHOR =
  "/usr/local/share/ca-certificates/controlclaw-pages-ca.crt";
const FEDORA_ANCHOR =
  "/etc/pki/ca-trust/source/anchors/controlclaw-pages-ca.pem";
const INSIDE = "trust-check.localhost";
const OUTSIDE = "trust-check.controlclaw.example";

/** One DER element: its tag, and its content (`body`) and where it ends in the buffer. */
type Der = { tag: number; body: Buffer; end: number };

/** The DER element at `at`, or null when it runs past the buffer or its length is not DER's. */
function derAt(buf: Buffer, at: number): Der | null {
  if (at + 2 > buf.length) return null;
  const tag = buf[at]!;
  let len = buf[at + 1]!;
  let start = at + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4 || start + n > buf.length) return null;
    len = 0;
    for (let k = 0; k < n; k++) len = len * 256 + buf[start + k]!;
    start += n;
  }
  const end = start + len;
  return end > buf.length ? null : { tag, body: buf.subarray(start, end), end };
}

/** The elements inside a constructed element's content, all of it, or null when it does not parse. */
function derChildren(body: Buffer): Der[] | null {
  const out: Der[] = [];
  for (let at = 0; at < body.length; ) {
    const e = derAt(body, at);
    if (!e) return null;
    out.push(e);
    at = e.end;
  }
  return out;
}

const NAME_CONSTRAINTS_OID = Buffer.from([0x55, 0x1d, 0x1e]); // 2.5.29.30

/**
 * Whether a CA certificate is limited to `localhost`, read the way a verifier reads it: the
 * TBSCertificate's extensions, of which exactly one is nameConstraints (2.5.29.30), marked
 * critical, permitting exactly one subtree, the dNSName `localhost`, and excluding exactly the two
 * address ranges 0.0.0.0/0 and ::/0. Nothing is decided by searching the bytes. Null when it is,
 * else why not.
 */
export function pagesCaProblem(pem: string): string | null {
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(pem);
  } catch {
    return "it is not a certificate";
  }
  // One block of any label: OpenSSL also reads X509 and TRUSTED CERTIFICATE, macOS takes the first
  // block whatever its label, NSS only CERTIFICATE. What is installed is printed again from `cert`.
  if ((pem.match(/-----BEGIN /g) ?? []).length !== 1 || !pem.includes("-----BEGIN CERTIFICATE-----"))
    return "it is not one certificate";
  if (!cert.ca) return "it is not a certificate authority";
  const unreadable = "its extensions could not be read";
  // Certificate ::= SEQUENCE { tbsCertificate, signatureAlgorithm, signature }
  const top = derAt(cert.raw, 0);
  const tbs = top && top.tag === 0x30 ? derChildren(top.body)?.[0] : null;
  const fields = tbs && tbs.tag === 0x30 ? derChildren(tbs.body) : null;
  // TBSCertificate's last field, [3] EXPLICIT Extensions (version 3).
  const explicit = fields?.find((f) => f.tag === 0xa3);
  if (!fields) return unreadable;
  if (!explicit) return "it has no name constraints, so it could vouch for any website";
  const seq = derAt(explicit.body, 0);
  const extensions = seq && seq.tag === 0x30 && seq.end === explicit.body.length ? derChildren(seq.body) : null;
  if (!extensions) return unreadable;
  const found: Der[][] = [];
  for (const ext of extensions) {
    // Extension ::= SEQUENCE { extnID OBJECT IDENTIFIER, critical BOOLEAN DEFAULT FALSE, extnValue OCTET STRING }
    const parts = ext.tag === 0x30 ? derChildren(ext.body) : null;
    if (!parts || parts.length < 2 || parts[0]!.tag !== 0x06) return unreadable;
    if (parts[0]!.body.equals(NAME_CONSTRAINTS_OID)) found.push(parts);
  }
  if (found.length === 0) return "it has no name constraints, so it could vouch for any website";
  // OpenSSL already refuses a repeated extension (then cert.ca is false); kept for any other parser.
  if (found.length > 1) return "it has more than one name constraints extension";
  const parts = found[0]!;
  const critical = parts.length === 3 && parts[1]!.tag === 0x01 && parts[1]!.body.length === 1 && parts[1]!.body[0] === 0xff;
  if (!critical) return "its name constraints are not marked critical";
  const value = parts[parts.length - 1]!;
  if (value.tag !== 0x04) return unreadable;
  // NameConstraints ::= SEQUENCE { permittedSubtrees [0] GeneralSubtrees OPTIONAL, excludedSubtrees [1] ... }
  const nc = derAt(value.body, 0);
  const sections = nc && nc.tag === 0x30 && nc.end === value.body.length ? derChildren(nc.body) : null;
  if (!sections) return unreadable;
  // GeneralSubtree ::= SEQUENCE { base GeneralName, minimum [0] DEFAULT 0, maximum [1] OPTIONAL }: the bases.
  const bases = (tag: number): Der[] | null => {
    const s = sections.filter((x) => x.tag === tag);
    if (s.length !== 1) return s.length === 0 ? [] : null;
    const subtrees = derChildren(s[0]!.body);
    if (!subtrees) return null;
    const out: Der[] = [];
    for (const st of subtrees) {
      const inner = st.tag === 0x30 ? derChildren(st.body) : null;
      if (!inner || inner.length !== 1) return null; // a minimum or maximum: not what the console makes
      out.push(inner[0]!);
    }
    return out;
  };
  if (sections.some((x) => x.tag !== 0xa0 && x.tag !== 0xa1)) return unreadable;
  const permitted = bases(0xa0);
  const excluded = bases(0xa1);
  if (!permitted || !excluded) return unreadable;
  // [2] dNSName, IA5String: exactly "localhost", and nothing else permitted.
  if (permitted.length !== 1 || permitted[0]!.tag !== 0x82 || permitted[0]!.body.toString("latin1") !== "localhost") {
    return "it is not limited to names under localhost";
  }
  // [7] iPAddress: address and mask, all zero: 8 bytes for IPv4, 32 for IPv6. Exactly those two.
  const allZero = (b: Buffer) => b.every((x) => x === 0);
  const ip = (n: number) => excluded.filter((e) => e.tag === 0x87 && e.body.length === n && allZero(e.body)).length === 1;
  if (excluded.length !== 2 || !ip(8) || !ip(32)) return "it does not exclude every IP address";
  return null;
}

/** The console's pages CA, and two leaves it signed (inside and outside its constraint), from its container. */
async function fromConsole(
  sys: Sys,
): Promise<{ ca: string; inside: string; outside: string } | string> {
  const compose = composeIn(CONSOLE_PROJECT, consoleDir(sys));
  const exec = (script: string) =>
    sys.run(
      compose("exec", "-T", "-u", "controlclaw", "console", "sh", "-c", script),
      { timeoutMs: 60_000 },
    );
  const ca = await exec("cat /data/ca/pages-ca.pem");
  if (ca.code !== 0 || !ca.stdout.includes("BEGIN CERTIFICATE"))
    return "The console is not running, or has no pages CA yet. Start it with controlclaw console up, then try again.";
  const leaf = (name: string) =>
    [
      'd="$(mktemp -d)"; trap \'rm -rf "$d"\' EXIT; cd "$d" || exit 1',
      `openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout k.pem -subj "/CN=${name}" -out r.csr 2>/dev/null || exit 1`,
      `printf 'subjectAltName=DNS:${name}\\nextendedKeyUsage=serverAuth\\nbasicConstraints=CA:false\\n' > e.cnf`,
      "openssl x509 -req -in r.csr -CA /data/ca/pages-ca.pem -CAkey /data/ca/pages-ca.key -CAserial s.srl -CAcreateserial -days 1 -extfile e.cnf 2>/dev/null",
    ].join("\n");
  const inside = await exec(leaf(INSIDE));
  const outside = await exec(leaf(OUTSIDE));
  if (inside.code !== 0 || outside.code !== 0)
    return "The console could not sign the test certificates (openssl in its container). Its log: controlclaw console logs";
  return { ca: ca.stdout, inside: inside.stdout, outside: outside.stdout };
}

/**
 * Whether this machine trusts the console's pages CA already: the copy `trust-ca` keeps is the
 * console's current CA. False when either cannot be read.
 */
export async function consoleTrustedAlready(sys: Sys): Promise<boolean> {
  const me = asOwner(sys);
  const copy = sys.read(trustedCopy(me));
  if (!copy) return false;
  const compose = composeIn(CONSOLE_PROJECT, consoleDir(me));
  const ca = await sys.run(compose("exec", "-T", "-u", "controlclaw", "console", "cat", "/data/ca/pages-ca.pem"), { timeoutMs: 60_000 });
  if (ca.code !== 0 || !ca.stdout.includes("BEGIN CERTIFICATE")) return false;
  try {
    return new X509Certificate(copy).fingerprint256 === new X509Certificate(ca.stdout).fingerprint256;
  } catch {
    return false;
  }
}

function sha1(pem: string): string {
  return new X509Certificate(pem).fingerprint.replaceAll(":", "");
}

/** `console trust-ca`. */
export async function consoleTrustCa(
  sys: Sys,
  io: Io,
  platform: NodeJS.Platform = process.platform,
): Promise<number> {
  const me = asOwner(sys);
  const owner = sudoUser(sys) ?? undefined;
  if (!loadConsole(me)) {
    io.err("No console was started here with controlclaw console up.");
    return 1;
  }
  const got = await fromConsole(me);
  if (typeof got === "string") {
    io.err(got);
    return 1;
  }
  const problem = pagesCaProblem(got.ca);
  if (problem) {
    io.err(
      `Refused: the console's CA is not safe to trust: ${problem}. Nothing was added.`,
    );
    return 1;
  }
  // What was checked is what is trusted: the certificate printed again from what was parsed, never
  // the console's text (the copy, the anchor, the keychain, NSS and the hash all read this one).
  const caPem = new X509Certificate(got.ca).toString();
  const dir = consoleDir(me);
  const ca = trustedCopy(me);
  // A CA trusted here before (an earlier console's): taken back first, so the copy always names what is trusted.
  const before = sys.read(ca);
  if (before && before.trim() !== caPem.trim()) {
    io.out("Taking back the CA of an earlier console first.");
    await consoleUntrustCa(sys, { out: () => {}, err: io.err }, platform);
  }
  sys.write(ca, caPem, { mode: 0o644, ...(owner ? { owner } : {}) });
  let takenBack = false;
  // The copy says what is trusted here: it goes again when the trust could not be added.
  const code = await (async (): Promise<number> => {
    const fp = new X509Certificate(caPem).fingerprint256;
    io.out(
      `The console's pages CA (SHA-256 ${fp}) can sign names under .localhost only, and no IP address.`,
    );

    if (platform === "darwin") {
      if (sys.euid === 0) {
        io.err(
          "Run trust-ca without sudo: it goes in your own login keychain.",
        );
        return 2;
      }
      const keychain = join(
        sys.env.HOME ?? "~",
        "Library/Keychains/login.keychain-db",
      );
      io.out(
        `Adding it to your login keychain (${keychain}), trusted for websites (SSL) only. macOS asks for your password.`,
      );
      const add = await sys.run(
        [
          "security",
          "add-trusted-cert",
          "-r",
          "trustRoot",
          "-p",
          "ssl",
          "-k",
          keychain,
          ca,
        ],
        { timeoutMs: 300_000 },
      );
      if (add.code !== 0) {
        io.err(
          `security add-trusted-cert: ${add.stderr.trim() || "refused"}. Nothing was added.`,
        );
        return 1;
      }
      // Checked the way Safari checks (SecTrust), with the keychain's trust settings.
      const tmpIn = join(dir, "trust-check-inside.pem");
      const tmpOut = join(dir, "trust-check-outside.pem");
      sys.write(tmpIn, got.inside, { mode: 0o600 });
      sys.write(tmpOut, got.outside, { mode: 0o600 });
      const inside = await sys.run([
        "security",
        "verify-cert",
        "-c",
        tmpIn,
        "-p",
        "ssl",
        "-s",
        INSIDE,
      ]);
      const outside = await sys.run([
        "security",
        "verify-cert",
        "-c",
        tmpOut,
        "-p",
        "ssl",
        "-s",
        OUTSIDE,
      ]);
      sys.remove(tmpIn);
      sys.remove(tmpOut);
      if (outside.code === 0) {
        await removeFromKeychain(sys, keychain, ca, caPem);
        takenBack = true;
        io.err(
          `Refused: with the CA trusted, macOS accepted a certificate it signed for ${OUTSIDE}, outside its constraint. The trust is taken back. Open the agents' pages another way (Tailscale Serve), and tell us your macOS version.`,
        );
        return 1;
      }
      // The outside name's refusal means something only when the inside name is accepted: with
      // both refused, the trust did not take (or the test certificates are not what they say), and
      // nothing was checked.
      if (inside.code !== 0) {
        await removeFromKeychain(sys, keychain, ca, caPem);
        takenBack = true;
        io.err(
          `Not checked: with the CA trusted, macOS did not accept the test certificate for ${INSIDE}, so its refusal of ${OUTSIDE} proves nothing. The trust is taken back. Run trust-ca again, and check the trust in Keychain Access if it says this twice.`,
        );
        return 1;
      }
      io.out(`Checked: macOS refuses a certificate this CA signed for ${OUTSIDE}, and accepts one for ${INSIDE}.`);
      const resolves = await sys.run([
        "dscacheutil",
        "-q",
        "host",
        "-a",
        "name",
        INSIDE,
      ]);
      if (!/ip_address|ipv6_address/.test(resolves.stdout)) {
        io.out(
          "This Mac does not send names under .localhost to itself: Safari will not find the agents' pages. Add a line per agent to /etc/hosts, such as: 127.0.0.1 atlas.localhost sandbox.atlas.localhost",
        );
      }
      io.out("Undo with: controlclaw console untrust-ca");
      return 0;
    }

    // Linux: Chrome and Chromium read the user's NSS store, the system's tools its own store, and
    // Firefox its profile's store.
    if (sys.euid === 0) {
      const debian =
        sys.exists("/usr/sbin/update-ca-certificates") ||
        sys.exists("/usr/bin/update-ca-certificates");
      const anchor = debian ? LINUX_ANCHOR : FEDORA_ANCHOR;
      sys.write(anchor, caPem, { mode: 0o644 });
      const upd = await sys.run(
        debian ? ["update-ca-certificates"] : ["update-ca-trust", "extract"],
        { timeoutMs: 120_000 },
      );
      if (upd.code !== 0) {
        sys.remove(anchor);
        io.err(
          `${debian ? "update-ca-certificates" : "update-ca-trust"}: ${upd.stderr.trim() || "failed"}. Nothing was added.`,
        );
        return 1;
      }
      io.out(
        `Added to the system's store (${anchor}): curl, git and other tools trust it, for every use and not only websites (the system's store has no such limit; the CA can still sign only names under .localhost). Browsers keep their own stores: run trust-ca again without sudo for Chrome and Chromium.`,
      );
    } else {
      const nss = join(sys.env.HOME ?? "", ".pki/nssdb");
      const certutil = await sys.run(["certutil", "-H"]);
      if (certutil.code === 127) {
        io.err(
          "certutil is not installed (Debian and Ubuntu: sudo apt install libnss3-tools). Nothing was added.",
        );
        return 1;
      }
      if (!sys.exists(join(nss, "cert9.db"))) {
        // A user who never ran Chrome has no store: certutil makes the files, not the folder.
        await sys.run(["mkdir", "-p", "-m", "700", nss]);
        const init = await sys.run([
          "certutil",
          "-d",
          `sql:${nss}`,
          "-N",
          "--empty-password",
        ]);
        if (init.code !== 0) {
          io.err(`certutil could not make ${nss}: ${init.stderr.trim()}`);
          return 1;
        }
      }
      const add = await sys.run([
        "certutil",
        "-d",
        `sql:${nss}`,
        "-A",
        "-t",
        "C,,",
        "-n",
        TRUST_NAME,
        "-i",
        ca,
      ]);
      if (add.code !== 0) {
        io.err(
          `certutil: ${add.stderr.trim() || "refused"}. Nothing was added.`,
        );
        return 1;
      }
      io.out(
        `Added to your browsers' store (${nss}), trusted for websites only: Chrome and Chromium use it after a restart. Firefox: Settings, Privacy & Security, Certificates, View Certificates, Authorities, Import ${ca}. The system's own tools: sudo controlclaw console trust-ca.`,
      );
    }
    io.out("Undo with: controlclaw console untrust-ca");
    return 0;
  })();
  if (code !== 0 && (takenBack || before?.trim() !== caPem.trim())) sys.remove(ca);
  return code;
}

async function removeFromKeychain(
  sys: Sys,
  keychain: string,
  file: string,
  pem: string,
): Promise<void> {
  await sys.run(["security", "remove-trusted-cert", file], {
    timeoutMs: 300_000,
  });
  await sys.run(["security", "delete-certificate", "-Z", sha1(pem), keychain]);
}

/** `console untrust-ca`: takes back what trust-ca added here. */
export async function consoleUntrustCa(
  sys: Sys,
  io: Io,
  platform: NodeJS.Platform = process.platform,
): Promise<number> {
  const ca = trustedCopy(asOwner(sys));
  const pem = sys.read(ca);
  // The system's store is taken back with or without the copy: the user's own untrust-ca, run
  // first, removes the copy, and the anchor must not stay behind.
  if (platform !== "darwin" && sys.euid === 0 && !pem) {
    const removed = await removeSystemAnchors(sys, io);
    if (!removed)
      io.out(
        "trust-ca was not run here with sudo: nothing to take back from the system's store.",
      );
    return 0;
  }
  if (!pem) {
    io.out(
      "trust-ca was not run here (no copy of the CA in the CLI's folder): nothing to take back.",
    );
    return 0;
  }
  if (platform === "darwin") {
    const keychain = join(
      sys.env.HOME ?? "~",
      "Library/Keychains/login.keychain-db",
    );
    await removeFromKeychain(sys, keychain, ca, pem);
    const left = await sys.run([
      "security",
      "find-certificate",
      "-Z",
      "-a",
      keychain,
    ]);
    if (left.stdout.includes(sha1(pem))) {
      io.err(
        `The CA is still in ${keychain}. Remove "ControlClaw agents' pages on this machine (*.localhost only)" in Keychain Access.`,
      );
      return 1;
    }
    io.out(
      `Removed the console's pages CA from your login keychain (${keychain}).`,
    );
  } else if (sys.euid === 0) {
    await removeSystemAnchors(sys, io);
  } else {
    const nss = join(sys.env.HOME ?? "", ".pki/nssdb");
    const del = await sys.run([
      "certutil",
      "-d",
      `sql:${nss}`,
      "-D",
      "-n",
      TRUST_NAME,
    ]);
    io.out(
      del.code === 0
        ? `Removed it from your browsers' store (${nss}).`
        : `It was not in your browsers' store (${nss}).`,
    );
    io.out(
      "If you added it to the system's store with sudo, run: sudo controlclaw console untrust-ca. In Firefox, delete it under Authorities.",
    );
  }
  if (platform === "darwin" || sys.euid !== 0) sys.remove(ca);
  return 0;
}

/** The anchors `sudo trust-ca` adds, removed from the system's store. Whether there was one. */
async function removeSystemAnchors(sys: Sys, io: Io): Promise<boolean> {
  let any = false;
  for (const anchor of [LINUX_ANCHOR, FEDORA_ANCHOR]) {
    if (!sys.exists(anchor)) continue;
    any = true;
    sys.remove(anchor);
    await sys.run(
      anchor === LINUX_ANCHOR
        ? ["update-ca-certificates", "--fresh"]
        : ["update-ca-trust", "extract"],
      { timeoutMs: 120_000 },
    );
    io.out(`Removed it from the system's store (${anchor}).`);
  }
  return any;
}

/** For `console down --purge`: what is still trusted here, and how to take it back. */
export function trustLeftLines(sys: Sys): string[] {
  if (!sys.read(trustedCopy(sys))) return [];
  return [
    `This machine still trusts the purged console's pages CA ("${TRUST_NAME}"), whose key is now deleted with its data. It can sign nothing more, but take it back: controlclaw console untrust-ca (before a new console up, which replaces the copy it reads).`,
  ];
}
