import { createHmac, randomInt, timingSafeEqual } from "node:crypto";

/**
 * The adoption code and its HMAC exchange (docs/plans/byoc.md §2, control-plane-contract.md
 * "Adopted firewalls"). The same construction as a standalone firewall's pairing
 * (`rust/crates/cc-local/src/pairing.rs`) with its own tags: 12 characters of Crockford base32 (60
 * bits), the code never crosses the network, each side proves it knows the code with an HMAC over
 * the exact bytes it sends.
 */

/** Crockford's base32: no I, L, O or U. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const CODE_LEN = 12;
export const ADOPT_CODE_TTL_MS = 10 * 60 * 1000;
/** At most this many codes wait at once per organization. */
export const ADOPT_CODES_PENDING_MAX = 5;
/** Wrong tries per address per minute, then 429 (as `/pair`). */
export const ADOPT_FAILURES_PER_MINUTE = 10;
export const REQUEST_TAG = "cc-adopt-v1 request\n";
export const RESPONSE_TAG = "cc-adopt-v1 response\n";

/** A new code, grouped by four for reading aloud: `4F7K-92QD-XM3P`. */
export function newAdoptCode(): string {
  let raw = "";
  for (let i = 0; i < CODE_LEN; i++) raw += ALPHABET[randomInt(0, 32)];
  return raw.match(/.{4}/g)!.join("-");
}

/** The code as the HMAC key: upper case, no dashes or spaces, O read as 0 and I or L as 1. Null when malformed. */
export function normalizeAdoptCode(code: string): string | null {
  const s = [...code]
    .filter((c) => c !== "-" && c !== " " && c !== "\t")
    .map((c) => {
      const u = c.toUpperCase();
      return u === "O" ? "0" : u === "I" || u === "L" ? "1" : u;
    })
    .join("");
  return s.length === CODE_LEN && [...s].every((c) => ALPHABET.includes(c)) ? s : null;
}

export function hmacHex(code: string, tag: string, text: string): string {
  return createHmac("sha256", code).update(tag).update(text).digest("hex");
}

/** Equal in time, whatever the first difference. */
export function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length || !/^[0-9a-f]*$/i.test(a) || !/^[0-9a-f]*$/i.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

/** What the firewall sends inside `request` (a JSON string, so the proof covers its exact bytes). */
export type AdoptRequest = {
  v: 1;
  nonce: string;
  role: "mitm";
  public_key: string;
  ca_fingerprint?: string | null;
  facts?: {
    hostname?: string | null;
    os?: string | null;
    arch?: string | null;
    version?: string | null;
    install?: "docker" | "host" | null;
    standalone?: boolean | null;
  } | null;
};

/** What the console answers inside `adoption`. */
export type Adoption = {
  v: 1;
  nonce: string;
  vm_id: string;
  organization_id: string;
  organization_name: string;
  saas_public_key: string;
  console_url: string;
  pages_address: string | null;
};

/** The answer: `adoption` and its MAC under the code. */
export function signAdoption(code: string, adoption: Adoption): { adoption: string; mac: string } {
  const text = JSON.stringify(adoption);
  return { adoption: text, mac: hmacHex(code, RESPONSE_TAG, text) };
}
