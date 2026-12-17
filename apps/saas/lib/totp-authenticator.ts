import { createHmac } from "crypto";

/**
 * A six-digit TOTP code from the key the enrolment page shows, which is what a phone does after it
 * scans the QR.
 *
 * Written out (RFC 4648 base32 + RFC 6238) rather than pulled from a library on purpose: the point
 * of the test is that a code produced the way a real authenticator app produces one is accepted, so
 * borrowing the server's own generator would let a wrong shared assumption pass unnoticed. It is
 * also why this takes the base32 key exactly as the page prints it.
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base32 → bytes. Padding and lower case are tolerated; a real key has neither. */
export function base32Decode(input: string): Buffer {
  const clean = input.replace(/=+$/, "").replace(/\s+/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = ALPHABET.indexOf(char);
    if (index === -1) throw new Error(`Not a base32 character: ${char}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/**
 * The code for a given moment. `offsetSteps` moves whole 30-second windows, which the tests use to
 * produce a code that is definitely *not* the current one.
 */
export function totp(base32Secret: string, options: { at?: Date; offsetSteps?: number; period?: number; digits?: number } = {}): string {
  const period = options.period ?? 30;
  const digits = options.digits ?? 6;
  const seconds = Math.floor((options.at?.getTime() ?? Date.now()) / 1000);
  const counter = Math.floor(seconds / period) + (options.offsetSteps ?? 0);

  const message = Buffer.alloc(8);
  // The counter is 64-bit; writing it as two 32-bit halves keeps this correct past 2038 without
  // reaching for BigInt.
  message.writeUInt32BE(Math.floor(counter / 2 ** 32), 0);
  message.writeUInt32BE(counter >>> 0, 4);

  const digest = createHmac("sha1", base32Decode(base32Secret)).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);

  return (binary % 10 ** digits).toString().padStart(digits, "0");
}

/**
 * Seconds left in the current window. A test that has just read a code can wait this out to be
 * sure the next one differs, instead of sleeping a whole period.
 */
export function secondsUntilNextStep(period = 30): number {
  return period - (Math.floor(Date.now() / 1000) % period);
}
