import "server-only";
import { DEFAULT_SUPPORT_EMAIL } from "@/lib/edition/support";

/**
 * The address customers are told to write to: the first address in `SUPPORT_EMAIL`, else the
 * edition's default (the cloud's support@controlclaw.com; none in the open edition, which then leaves
 * the "Write to" sentence out). Server only: client components get it from `lib/support-context.tsx`,
 * and shared functions take it as a parameter, so the browser never reads `SUPPORT_EMAIL`.
 */
export function supportAddress(): string | null {
  const first = (process.env.SUPPORT_EMAIL ?? "").split(",").map((s) => s.trim()).find(Boolean);
  return first ?? DEFAULT_SUPPORT_EMAIL;
}
