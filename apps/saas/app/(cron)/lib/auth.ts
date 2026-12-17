import { createHash, timingSafeEqual } from "node:crypto";

/**
 * True only for `Authorization: Bearer <CRON_SECRET>`, which is what Vercel Cron sends
 * (docs/ops/cron.md). Fails closed: with `CRON_SECRET` unset or blank nothing gets in.
 *
 * The secret is trimmed, since a value pasted with a trailing newline would otherwise never match
 * the header (HTTP trims header values). Both sides are hashed before the compare, so
 * `timingSafeEqual` always sees equal lengths and the time taken says nothing about the secret's
 * length or how much of it matched.
 */
export function cronAuthorized(authorization: string | null | undefined, secret: string | undefined = process.env.CRON_SECRET): boolean {
  const expected = secret?.trim();
  if (!expected || !authorization) return false;
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(authorization), digest(`Bearer ${expected}`));
}
