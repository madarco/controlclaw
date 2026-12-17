import "server-only";
import { createHmac } from "node:crypto";

/**
 * The visitor's IP from the request headers: `x-real-ip` (set by Vercel), else the first address
 * in `x-forwarded-for`. Null when neither is there, which only happens off Vercel without a proxy.
 */
export function clientIp(headers: Headers): string | null {
  const real = headers.get("x-real-ip")?.trim();
  if (real) return real;
  const first = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return first || null;
}

/**
 * Whether `clientIp` can be believed: on Vercel `x-real-ip` is set by the platform. Anywhere else,
 * or from `x-forwarded-for`, it is whatever the caller or a proxy in front put there.
 */
export function clientIpTrusted(headers: Headers, env: NodeJS.ProcessEnv = process.env): boolean {
  return env.VERCEL === "1" && !!headers.get("x-real-ip")?.trim();
}

/**
 * The IP as an HMAC with a server secret: no table holds the raw address. `purpose` keeps the
 * contact form's and the sign-up requests' hashes apart (`app/(auth)/lib/signup-request.server.ts`).
 */
export function hashIp(ip: string, purpose: "contact" | "signup" | "adopt" = "contact"): string {
  const key = process.env.BETTER_AUTH_SECRET || "controlclaw-contact-form";
  return createHmac("sha256", key).update(`${purpose}:${ip}`).digest("hex");
}
