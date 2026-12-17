/**
 * What the console's cookies are called, in one place, because two runtimes have to agree on it:
 * `lib/auth.ts` (Node) sets them and `proxy.ts` (Edge) looks for one to decide whether to redirect.
 *
 * ## Why `__Host-`
 *
 * Boxes and the console share `controlclaw.com` as their registrable domain until T-69, so a page
 * on any box can **set** a cookie the browser will then send to the console: `Domain=.controlclaw.com`
 * on a name of its choosing. It cannot read ours, but it can add a second copy of ours, and the
 * browser sends both with no way for us to tell them apart. Shadowing the session that way is a
 * denial of service at best and a session the attacker picked at worst.
 *
 * `__Host-` is the only thing that stops it outright: a browser refuses to store a cookie with that
 * prefix unless it is `Secure`, `Path=/` and has **no** `Domain` — and a cookie with no `Domain` is
 * host-only, which no other host can write. better-auth's own prefix is `__Secure-`, which enforces
 * only `Secure`, so the name is set here instead and `useSecureCookies` is turned off to stop the
 * library prepending its own on top (`lib/auth.ts`).
 *
 * Everything else the console reads from a cookie is served from this one prefix, so "no console
 * cookie other than a `__Host-` one is trusted" is a property of the prefix, not of a list.
 *
 * ## Plain-http local development
 *
 * A `__Host-` cookie must be `Secure`, and a browser drops a `Secure` cookie on `http://`. A
 * checkout running on `http://localhost:3000` therefore gets the unprefixed name and a non-secure
 * cookie — exactly what it gets today. Anything on https, which is every deployed environment and
 * every agentbox, gets the prefix.
 */

/** The console's own base URL, resolved the same way `authOptions.baseURL` resolves it. */
export function consoleBaseUrl(): string {
  return process.env.BETTER_AUTH_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "");
}

/**
 * True only when we KNOW the console is on https. An unconfigured base URL (no `BETTER_AUTH_URL`,
 * no `VERCEL_URL`) is a plain checkout, and answering "secure" there would emit a `__Host-` cookie
 * the browser drops on `http://localhost:3000` — an unbreakable login loop rather than a warning.
 */
export function cookiesAreSecure(): boolean {
  return consoleBaseUrl().startsWith("https://");
}

/**
 * The prefix every console cookie carries. It is a better-auth `cookiePrefix`, which the library
 * joins to the cookie's own name with a dot: `__Host-cc.session_token`.
 */
export const SESSION_COOKIE_PREFIX = cookiesAreSecure() ? "__Host-cc" : "cc";

