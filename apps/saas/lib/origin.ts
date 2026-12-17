import { checkOrigin, denialMessage, fetchRequestFacts, normalizeOrigin, requestOrigin } from "@controlclaw/origin-guard";

/**
 * The console's half of T-68: nothing may change state here unless the browser says it came from
 * the console itself.
 *
 * Why the console needs this at all. Every agent box is `<handle>.vm.controlclaw.com` and the
 * console is `controlclaw.com` — one registrable domain, so one **site**. A box owner has root on
 * their box and decides what it serves, and so does anybody who talks the agent into serving a
 * page. `SameSite=Lax` does not stop that page from making a credentialed request to the console,
 * because it is not cross-*site*; and the console's cookies were `SameSite=None` on top of that,
 * which opened it to any site at all. The fix is `SameSite=Lax` (see `lib/auth.ts`) plus this
 * check, which is what actually holds while boxes share a site with us (T-69 gives them their own).
 *
 * Applied in `proxy.ts` across `/api/*` rather than route by route, so a route added next month
 * gets it without anybody remembering to ask — `proxy.test.ts` is what fails if that stops being
 * true.
 *
 * A request with no `Cookie` header is left alone: the box callbacks (`/api/vm-agent/*`), the
 * Stripe webhook and Inngest are signed or bearer-authenticated and carry no browser credentials,
 * so there is nothing here for a cross-site page to spend. That is the guard's own rule, not a path
 * allowlist — a path allowlist is the thing that goes stale.
 */

/**
 * Origins whose requests may change console state. Empty entries are dropped by the guard, and by
 * better-auth's `trustedOrigins`, which is the other caller — hence the optional request.
 */
export function consoleOrigins(request?: Request): (string | null | undefined)[] {
  return [
    // The origin the browser actually addressed, read from `Host` — a forbidden header name, so a
    // page cannot choose it. That is what makes every Vercel preview and every dev tunnel work
    // without listing it, while still being a real same-origin test rather than a value the caller
    // supplied. (`X-Forwarded-Host` is deliberately not read: see requestOrigin.)
    request ? requestOrigin(request) : null,
    originOf(process.env.BETTER_AUTH_URL),
    originOf(process.env.NEXT_PUBLIC_APP_URL),
    // The dev tunnel. `pnpm dev:ngrok` writes it, and a box provisioned from a dev machine gets it
    // as its callback origin, so the console is genuinely browsed through it while testing.
    originOf(process.env.VM_CALLBACK_BASE_URL),
    process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : null,
  ];
}

function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return normalizeOrigin(new URL(url).origin);
  } catch {
    return null;
  }
}

/**
 * `null` when the request may proceed, or the 403 to answer it with.
 *
 * The body is JSON whatever the route would have answered: a request that fails this check is not
 * one the console made, so nothing is reading the shape of the reply.
 */
export function guardConsoleRequest(request: Request): Response | null {
  const verdict = checkOrigin(fetchRequestFacts(request), {
    allowed: consoleOrigins(request),
    // A top-level GET navigation (`Sec-Fetch-Mode: navigate`, into a tab rather than a frame) is
    // somebody arriving: the magic link in their mail client (`/api/auth/magic-link/verify`), the
    // email-verification and password-reset links, an OAuth provider redirecting to
    // `/api/auth/callback/*`, Stripe's `success_url` and `return_url`, and every redirect hop after
    // them. GET changes no state by our rule, so it is let through whatever its Origin or
    // Sec-Fetch-Site says. `Sec-Fetch-Dest` is not required to be `document`: production refused a
    // verification link that arrived with `dest=empty`. A POST, PUT, PATCH, DELETE or WebSocket
    // upgrade is never a navigation here and still gets the full check.
    allowTopLevelNavigation: true,
  });
  if (verdict.ok) return null;
  // The path, not the query: a refused request's query string is the attacker's text.
  const path = safePath(request.url);
  console.warn(`[origin] ${request.method} ${path}: ${denialMessage(verdict)} (${fetchMetadata(request)})`);
  return Response.json(
    { error: "This request did not come from the ControlClaw console.", code: "bad_origin" },
    { status: 403, headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * The Fetch Metadata that decided the verdict, for the log. Browsers only ever send short
 * lower-case tokens here; anything else is cut down so a caller cannot write into our logs.
 */
function fetchMetadata(request: Request): string {
  const token = (name: string) => {
    const value = request.headers.get(name);
    return value === null ? "-" : value.replace(/[^a-z0-9-]/gi, "").slice(0, 16) || "?";
  };
  const origin = request.headers.get("origin") === null ? "absent" : "present";
  return `site=${token("sec-fetch-site")} mode=${token("sec-fetch-mode")} dest=${token("sec-fetch-dest")} origin=${origin}`;
}

function safePath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "(unparseable)";
  }
}
