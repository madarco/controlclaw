import { z } from "zod";
import { isIPv4, isRoutableHostname } from "./front-proxy";

/** Link-local (the clouds' metadata service), multicast, unspecified and broadcast: never a Docker host. */
function unusableAddress(s: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return v4.slice(1).some((o) => Number(o) > 255) || (a === 169 && b === 254) || a === 0 || a >= 224;
  }
  // Other spellings of an IPv4 address (`2852039166`, `0xa9fea9fe`, `169.254.43518`), which ssh
  // resolves with inet_aton: only the four-number form is taken.
  if (/^[0-9.]+$/.test(s) || /^0x[0-9a-f.]+$/i.test(s)) return true;
  if (!s.includes(":")) return false; // a hostname
  const v6 = s.toLowerCase();
  // IPv4 inside IPv6 (`::ffff:a9fe:a9fe`, `::169.254.169.254`) is refused rather than decoded.
  if (v6.startsWith("::ffff:") || /^::[0-9.]+$/.test(v6) || v6.includes(".")) return true;
  return v6 === "::" || /^fe[89ab]/.test(v6) || v6.startsWith("ff");
}

/** A hostname or an IP address: no scheme, no path, no user, no port. */
const address = z
  .string()
  .trim()
  .min(1, "Type the server's address.")
  .max(253)
  .refine(
    (s) => /^[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*$/.test(s) || /^[0-9a-fA-F:]+$/.test(s),
    "A hostname or an IP address, with no port or user.",
  )
  .refine((s) => !unusableAddress(s), "Not a link-local, multicast or unspecified address.")
  // Hostnames are case-blind: one server is one entry, however it was typed.
  .transform((s) => s.toLowerCase());

/** A Unix user name, as useradd takes it. */
const sshUser = z
  .string()
  .trim()
  .regex(/^[a-z_][a-z0-9_-]{0,31}$/, "A user name: lower-case letters, digits, - and _, starting with a letter.")
  .refine((u) => u !== "root", "Use a user of its own, not root.");

export const addSshHostSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Give it a name.")
    .max(60)
    // It goes into a request card's title on the agents' MCP: one line.
    .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), "One line, with no control characters."),
  address,
  // A number, or digits as a form sends them: not `true`, `2e2`, `0x16` or `[22]`.
  port: z
    .union([z.number(), z.string().trim().regex(/^\d{1,5}$/, "A port: digits only.").transform(Number)])
    .pipe(z.number().int().min(1, "A port from 1 to 65535.").max(65535, "A port from 1 to 65535."))
    .default(22),
  user: sshUser.default("controlclaw"),
  /**
   * Filled by the agents' MCP with the agent that asked (a request a person approves), as
   * `adoptAgentSchema` has it; the console ignores it. Its description tells a model to leave it out.
   */
  requestedBy: z.string().max(64).optional().describe("Left out"),
});
export type AddSshHostInput = z.input<typeof addSshHostSchema>;

export const hostIdSchema = z.object({ id: z.string().min(1).max(64) });

/** Removing a host; `forgetBoxes` also forgets the rows of its boxes, for a host that is gone for good. */
export const removeHostSchema = z.object({ id: z.string().min(1).max(64), forgetBoxes: z.boolean().optional() });

export const trustHostKeySchema = z.object({
  id: z.string().min(1).max(64),
  /** The fingerprint the person compared with the server's: the key is trusted only if a new scan still shows it. */
  fingerprint: z.string().trim().regex(/^SHA256:[A-Za-z0-9+/]{43}$/, "A fingerprint as ssh-keygen prints it: SHA256:…"),
});

/** A box in Docker's memory limit, in GB (`DOCKER_MEMORY_GB`). */
export const dockerMemorySchema = z.object({
  id: z.string().min(1).max(64),
  gb: z.union([z.literal(2), z.literal(4), z.literal(8), z.literal(16), z.literal(32)]),
});

/**
 * Not private, shared (carrier-grade NAT), loopback, link-local, multicast or reserved: the
 * addresses no server on the internet has. The documentation ranges (`203.0.113.0/24` and the
 * others) are taken: they only make names that resolve nowhere, as a typo would.
 */
function publicIPv4(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const [a, b, c] = ip.split(".").map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && c === 0) return false; // IETF protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return false;
  return true;
}

/**
 * The names of the agents on a Docker host (docs/plans/docker-provider.md §3.5), set per host:
 *
 * - `sslip`: `<handle>.<ip-with-dashes>.sslip.io`, from the host's public IPv4 address. No DNS to set up.
 * - `domain`: `<handle>.<domain>`, with a wildcard record for the domain pointing at the host.
 * - `local`: This machine only. `<handle>.localhost`, served on this machine's 127.0.0.1:443 with
 *   certificates from the console's own CA, which the owner trusts once (`controlclaw console trust-ca`).
 * - `none`: the host has no public address. The agents have no public pages.
 *
 * An agent keeps the name it was created with: a change here is for new agents only.
 */
export const publicNamesSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("sslip"),
    ip: z
      .string()
      .trim()
      .refine(publicIPv4, "The server's public IPv4 address, such as 203.0.113.7. Not a private or local one."),
  }),
  z.object({
    mode: z.literal("domain"),
    domain: z
      .string()
      .trim()
      .toLowerCase()
      .transform((s) => s.replace(/^\.+|\.+$/g, ""))
      .refine((s) => isRoutableHostname(s) && s.length <= 190, "A domain such as agents.example.com: letters, digits and hyphens.")
      .refine((s) => !/^[0-9.]+$/.test(s) && !/\.[0-9]+$/.test(s), "A domain, not an address.")
      .refine((s) => !/(^|\.)(sslip|nip)\.io$/.test(s), "For sslip.io names, choose The server's address instead."),
  }),
  z.object({ mode: z.literal("local") }),
  z.object({ mode: z.literal("none") }),
]);
export type PublicNames = z.infer<typeof publicNamesSchema>;

export const setPublicNamesSchema = z.object({
  id: z.string().min(1).max(64),
  names: publicNamesSchema,
});
