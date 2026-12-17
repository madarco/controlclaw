import { isSelfHosted } from "./runtime-env";

/**
 * The console's address for a person on another machine (docs/features/tailscale.md, "Remote access
 * to a console on one machine").
 *
 * A self-hosted console on one machine is at `http://localhost:3000` (`BETTER_AUTH_URL`), which only
 * that machine can open. With Remote access on, it is also at `https://<node>.<tailnet>.ts.net`, and
 * a link that goes to a person (an email, an invitation, an MCP answer) uses that one. The boxes'
 * callback is not this and does not change.
 *
 * The address is the one the console's Tailscale container reported, kept here by the console's
 * process (one process: a self-hosted console is one container) and set at its start and on every
 * change. Never read from a request: a link in an email must not follow a `Host` header somebody
 * else chose. The cloud is never self-hosted, so it always gets null here.
 */

const KEY = Symbol.for("controlclaw.consoleTailnetOrigin");
type Holder = { [KEY]?: string | null };

/** Set by the console's start and by Remote access (connect, disconnect, a status read). */
export function setConsoleTailnetOrigin(origin: string | null): void {
  (globalThis as Holder)[KEY] = isSelfHosted() ? origin : null;
}

/** The console's `ts.net` origin; null when Remote access is off, and always in the cloud. */
export function consoleTailnetOrigin(): string | null {
  if (!isSelfHosted()) return null;
  return (globalThis as Holder)[KEY] ?? null;
}

/** The console's address for links that go to a person: the `ts.net` one when there is one, else `fallback`. */
export function consoleBrowserBase(fallback: string): string {
  return (consoleTailnetOrigin() ?? fallback).replace(/\/+$/, "");
}

/**
 * A link better-auth built from its base URL (a magic link, a reset link, a verification link), moved
 * to the `ts.net` origin when there is one. Asked for from the base URL itself (`requestOrigin`, a
 * person on the console's machine, by the request's `Host`), it stays there: that browser may not be
 * on the tailnet. Only the two known origins are ever used; anything not on the base URL's origin is
 * left as it is.
 */
export function browserLink(url: string, base: string, request?: { headers?: Headers } | null): string {
  const to = consoleTailnetOrigin();
  if (!to || !base) return url;
  try {
    const u = new URL(url);
    const from = new URL(base);
    if (u.origin !== from.origin) return url;
    if (request?.headers?.get("host")?.toLowerCase() === from.host.toLowerCase()) return url;
    return `${to}${u.pathname}${u.search}${u.hash}`;
  } catch {
    return url;
  }
}

/**
 * A redirect to one of the console's own pages. Self-hosted, it is relative, so a browser on the
 * `ts.net` address stays there (an absolute one from the base URL would send it to `localhost`).
 * The cloud keeps the absolute address it always had.
 */
export function ownPageRedirect(target: URL): string {
  return isSelfHosted() ? `${target.pathname}${target.search}${target.hash}` : target.toString();
}
