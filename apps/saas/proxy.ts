import { NextRequest, NextResponse } from "next/server";
import { getSessionCookie } from "better-auth/cookies";
import { SESSION_COOKIE_PREFIX } from "@/lib/auth.cookies";
import { guardConsoleRequest } from "@/lib/origin";
import { isE2eBuild } from "@/lib/e2e-build";
import { CONSOLE_PATHNAME_HEADER } from "@/lib/console-pathname";
import { consoleRootRedirect } from "@/lib/console-root";

export async function proxy(request: NextRequest) {
  // T-68: every state-changing request that carries console cookies must say it came from the
  // console. First, and for every matched path, so a route cannot be added without it — the
  // matcher below is the only place that decides what is covered. See lib/origin.ts.
  const refused = guardConsoleRequest(request);
  if (refused) return refused;

  // Past the Origin check the API routes are on their own: each one authenticates its own caller
  // (a session, a box's bearer JWT, a webhook signature), and a 401 there beats a redirect to a
  // login page that no API client can follow.
  if (request.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.next();
  }

  if (request.nextUrl.pathname === "/") {
    // The website's home page in the cloud; a console with no website sends `/` to the console or to
    // sign-in (lib/console-root.ts). The cookie only picks the redirect: /dashboard checks the session.
    const signedIn = Boolean(getSessionCookie(request, { cookiePrefix: SESSION_COOKIE_PREFIX }));
    const target = consoleRootRedirect(signedIn);
    return target ? NextResponse.redirect(new URL(target + request.nextUrl.search, request.url)) : NextResponse.next();
  }

  // A self-hosted console's first run: nobody has an account yet (docs/features/self-hosted.md). In
  // the matcher all the same, so its form's POST passes the Origin check above.
  if (request.nextUrl.pathname === "/setup") {
    return NextResponse.next();
  }

  // Return 404 for /demo/* routes if not in development (or CI's e2e build, see lib/e2e-build.ts)
  if (request.nextUrl.pathname.startsWith("/demo/") && process.env.NODE_ENV !== "development" && !isE2eBuild()) {
    return new NextResponse(null, { status: 404 });
  }

  // Only the prefix we actually set. Reading the unprefixed name on https would hand any box on
  // controlclaw.com a way to suppress this redirect with `cc.session_token=x; Domain=...` — the
  // shadowing __Host- exists to stop. This decides a redirect, not who somebody is.
  const sessionCookie = getSessionCookie(request, { cookiePrefix: SESSION_COOKIE_PREFIX });

  if (!sessionCookie) {
    // The whole path, query included: the Google sign-in lands on `/oauth/callback?code=…&state=…`,
    // and dropping the query on the way through the login page loses the code for good.
    const back = request.nextUrl.pathname + request.nextUrl.search;
    return NextResponse.redirect(new URL("/login?returnUrl=" + encodeURIComponent(back), request.url));
  }

  /**
   * Hand the path to the server components below.
   *
   * A layout is not told which page it is wrapping, and `ConsoleLayout` is the one place both
   * `/dashboard` and `/settings` pass through — which makes it the only sensible home for the
   * two-factor requirement gate, and that gate has to let `/settings/security` through or it traps
   * people on the page that would fix them. This is the supported way to give a layout the path.
   *
   * It is a hint for routing, never for authorization: it decides which redirect to consider, and
   * every permission behind it is still checked from the session.
   */
  const forwarded = new Headers(request.headers);
  forwarded.set(CONSOLE_PATHNAME_HEADER, request.nextUrl.pathname);
  return NextResponse.next({ request: { headers: forwarded } });
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - signin (legacy signin URL — redirects to /onboarding)
     * - login (login page — must be reachable while unauthenticated)
     * - onboarding (signup wizard — step 1 must be reachable while unauthenticated)
     * - verify (verification routes)
     * - invite (invitation acceptance page)
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico / favicon.svg / apple-touch-icon.png (favicons)
     * - console-icon.svg / console-icon.ico / console-apple-touch-icon.png (the console's favicons)
     * - pricing (pricing page)
     * - product (the public product pages: /product and /product/<feature>; not any other path
     *   that starts with "product")
     * - home (home page)
     * - oauth (the MCP sign-in pages: each checks the session itself and sends a signed-out person to
     *   `/login` with the whole OAuth query; the redirect below would drop the query)
     * - connector-icons (the app logos: public files, the same for everyone)
     * - privacy / terms (public legal pages — Google requires them to be reachable
     *   without a session before an OAuth app can go "In production")
     * - about / contact / compare / security (the public company, security and compare pages in
     *   app/(site); the console's security pages are under /dashboard and /settings)
     * - product (the public product overview and feature pages)
     * - opengraph-image / twitter-image / sitemap.xml / robots.txt (the site's share card, sitemap and
     *   robots file, read by search engines and link previews that never sign in)
     * - og/ (the pages the share cards are screenshotted from, e.g. /og/home; not indexed)
     * - 149e9513-01fa-4fb0-aad4-566afd725d1b/ (BotID's challenge script and proxy, `withBotId` in
     *   next.config.ts: the sign-up pages load them signed out, see docs/features/sign-up.md)
     * - monitoring (the Sentry tunnel, `tunnelRoute` in next.config.ts: signed-out pages POST their
     *   errors there, and a redirect to /login made every one of those fail with 405)
     *
     * `api` is NOT excluded any more: the Origin check above has to see it. The handler returns
     * early for those paths, so the session redirect still does not apply to them.
     */
    "/((?!signin|login|oauth/|onboarding|verify|invite|docs|blog|changelog|images|_next/static|_next/image|connector-icons/|favicon.ico|pricing|privacy|terms|about|contact|compare|security|product(?:/|$)|monitoring|149e9513-01fa-4fb0-aad4-566afd725d1b/|black-friday|devserver|.well-known|favicon.svg|apple-touch-icon.png|console-icon.svg|console-icon.ico|console-apple-touch-icon.png|bg_noise.png|opengraph-image|twitter-image|og/|sitemap.xml|robots.txt|^$).*)",
  ],
};
