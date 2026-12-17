/**
 * One Origin check for everything ControlClaw serves to a browser, and one way to read a cookie
 * that cannot carry the `__Host-` prefix.
 *
 * Why it has to be shared. Every agent box is `<handle>.vm.controlclaw.com` and the console is
 * `controlclaw.com`, so all of them are one **site** under the Public Suffix List. `SameSite=Lax`
 * only stops a page on another *site*; it does nothing between two boxes, or between a box and the
 * console. A box owner has root on their box and decides what it serves, so a page on box A can
 * make a credentialed request to box B, or to the console, and the browser will attach B's (or the
 * console's) cookies. Until boxes get their own registrable domain (T-69) the Origin check is what
 * stands between those two boxes, which makes it load-bearing on every state-changing route and
 * every WebSocket upgrade. One helper, so a route added next month cannot quietly get a weaker one.
 *
 * The check, in order:
 *
 *   1. A request that carries no browser credentials is not this helper's problem. It has no
 *      cookie to spend, so whatever else authenticates it (a bearer JWT, a webhook signature) is
 *      what decides. Pass `uncredentialed: "check"` to guard those too.
 *   2. `Sec-Fetch-Site: cross-site` is refused outright, whatever the Origin claims. Nothing we
 *      serve is legitimately reached from another site — except a top-level navigation, which
 *      `allowTopLevelNavigation` re-admits (somebody clicking a link to their agent, or a sign-in
 *      link in their mail). A top-level navigation is a GET/HEAD with `Sec-Fetch-Mode: navigate`
 *      whose destination is not a frame, embed or object; `Sec-Fetch-Dest` is not required to be
 *      `document`, because browsers do not all send that. The exemption is decided before the
 *      Origin is looked at, and holds whatever Origin the navigation carries: it is a GET, which
 *      changes nothing by our rule.
 *   3. An `Origin` that is present must be one we expect, compared exactly after normalisation.
 *      This is the rule that does the work between two boxes: a browser sets `Origin` on every
 *      fetch, every XHR, every form POST and every WebSocket handshake, and a page cannot forge it.
 *   4. A state-changing request with no `Origin` at all is refused. A browser always sends one
 *      here, so an absent one is either a non-browser client (which has nothing to spend) or an
 *      attempt to slip past rule 3.
 *
 * A read with no Origin is allowed: that is a plain navigation or a subresource, and the same-origin
 * policy already stops another origin from reading the answer.
 */

/** Methods that do not change state. Everything else is state-changing, as is a WebSocket upgrade. */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export type OriginDenial = "cross_site" | "bad_origin" | "missing_origin";

export type OriginVerdict = { ok: true } | { ok: false; reason: OriginDenial; origin: string | null };

/** What the check needs to know about a request, independent of which HTTP runtime served it. */
export interface RequestFacts {
  /** The real method. Behind a `forward_auth` sub-request that is `X-Forwarded-Method`. */
  method: string;
  origin: string | null;
  secFetchSite: string | null;
  secFetchMode: string | null;
  secFetchDest: string | null;
  /** A WebSocket handshake, which is state-changing however safe its method looks. */
  isUpgrade: boolean;
  /** True when the request carries a `Cookie` header — i.e. it spends browser credentials. */
  credentialed: boolean;
}

export interface OriginPolicy {
  /** The origins allowed, exactly. Nullish entries are dropped, so callers can pass what they have. */
  allowed: readonly (string | null | undefined)[];
  /**
   * Let a cross-site **top-level document navigation** through: somebody following a link to their
   * agent from anywhere. It lands them on the box's own page and everything after that is
   * same-origin, so it cannot be turned into a state change the attacker gets to see.
   */
  allowTopLevelNavigation?: boolean;
  /** What to do with a request that carries no cookie. Default: allow — it has nothing to spend. */
  uncredentialed?: "allow" | "check";
}

/**
 * `https://Example.COM:443` and `https://example.com` are the same origin; a browser sends the
 * second form, but a value read off disk or out of an environment variable may not. Lower-case the
 * scheme and host, drop a default port, drop any path. Anything unparseable is returned trimmed so
 * it can only ever fail to match.
 */
export function normalizeOrigin(origin: string | null | undefined): string | null {
  if (!origin) return null;
  const raw = origin.trim();
  if (!raw || raw === "null") return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return raw;
    const defaultPort = url.protocol === "https:" ? "443" : "80";
    const port = url.port && url.port !== defaultPort ? `:${url.port}` : "";
    return `${url.protocol}//${url.hostname.toLowerCase()}${port}`;
  } catch {
    return raw;
  }
}

/** True for a POST/PUT/PATCH/DELETE, and for any WebSocket handshake whatever its method says. */
export function isStateChanging(facts: Pick<RequestFacts, "method" | "isUpgrade">): boolean {
  return facts.isUpgrade || !SAFE_METHODS.has(facts.method.toUpperCase());
}

/**
 * Destinations a navigation can have when it loads us *inside* another page rather than in a tab
 * of its own. Everything else a navigation can carry is top-level.
 */
const EMBEDDED_DESTS = new Set(["iframe", "frame", "fencedframe", "embed", "object"]);

type Navigation = "top-level" | "framed" | null;

/**
 * A navigation: the browser is *going* to that page, not reading it from another one. Only ever
 * true for a safe method, and never for an upgrade. `Sec-Fetch-Mode: navigate` cannot be set by a
 * page (`fetch()` refuses it), so it is the browser's own word that this is a navigation.
 *
 * Top-level is decided by what the navigation is NOT: anything but an embedded destination. It is
 * not `dest === "document"`, because real browsers send other values on a top-level navigation.
 * Production saw a verification link clicked from the owner's mail arrive as
 * `Sec-Fetch-Site: cross-site`, `Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: empty`, no Origin,
 * with a console cookie — and refused it, three times in a row. Keying on the embedded
 * destinations instead keeps the one distinction that matters (a tab versus a frame, which is a
 * clickjacking question) and does not depend on every browser spelling "document" the same way.
 */
function navigationKind(facts: RequestFacts): Navigation {
  if (isStateChanging(facts) || facts.secFetchMode !== "navigate") return null;
  return EMBEDDED_DESTS.has(facts.secFetchDest ?? "") ? "framed" : "top-level";
}

export function checkOrigin(facts: RequestFacts, policy: OriginPolicy): OriginVerdict {
  if (!facts.credentialed && (policy.uncredentialed ?? "allow") === "allow") return { ok: true };

  const origin = normalizeOrigin(facts.origin);
  const navigation = navigationKind(facts);

  // A top-level GET/HEAD navigation is never refused for where it came from. It is not
  // state-changing by our rule (an upgrade or any other method never gets here, see
  // navigationKind), and it is how people arrive: a magic link, verification, invitation or
  // password-reset link clicked in Gmail, an OAuth provider redirecting back, Stripe's return_url.
  // Those arrive with `Sec-Fetch-Site: cross-site`, and every hop of the redirect that follows
  // (verify → callbackURL → dashboard) keeps it. What the landed page does next is same-origin and
  // is checked on its own.
  if (policy.allowTopLevelNavigation && navigation === "top-level") return { ok: true };
  // A framed navigation gets no exception. The one page that was meant to be framed, the live
  // browser, opens in a tab of its own now (docs/plans/browser-enrollment.md §9), so being loaded
  // inside another page is judged like any other request: cross-site is refused.

  if (facts.secFetchSite === "cross-site") return { ok: false, reason: "cross_site", origin };

  if (origin !== null) {
    const allowed = policy.allowed.map((o) => normalizeOrigin(o)).filter((o): o is string => o !== null);
    return allowed.includes(origin) ? { ok: true } : { ok: false, reason: "bad_origin", origin };
  }

  // No Origin header at all. A browser always sends one on anything that changes state.
  if (isStateChanging(facts)) return { ok: false, reason: "missing_origin", origin: null };
  return { ok: true };
}

/** One line for the log when a request is refused, with nothing in it the refused page chose. */
export function denialMessage(verdict: { reason: OriginDenial; origin: string | null }): string {
  if (verdict.reason === "cross_site") return "refused a cross-site request";
  if (verdict.reason === "missing_origin") return "refused a state-changing request with no Origin";
  return `refused an unexpected Origin: ${verdict.origin ?? "(none)"}`;
}

/* ------------------------------------------------------------------ runtime adapters ---- */

/** The shape of `IncomingMessage` this module needs, without importing `node:http` into the app. */
export interface NodeRequestLike {
  method?: string | undefined;
  headers: Record<string, string | string[] | undefined>;
}

function one(value: string | string[] | undefined): string | null {
  if (value === undefined) return null;
  return Array.isArray(value) ? (value[0] ?? null) : value;
}

/**
 * Facts from a `node:http` request.
 *
 * `methodOverride` exists for Caddy's `forward_auth`, which asks this server a GET about a request
 * that may have been a POST and puts the real one in `X-Forwarded-Method`. Getting that wrong would
 * make every write look like a read.
 */
export function nodeRequestFacts(req: NodeRequestLike, methodOverride?: string | null): RequestFacts {
  const headers = req.headers;
  const forwarded = one(headers["x-forwarded-method"]);
  return {
    method: (methodOverride ?? forwarded ?? req.method ?? "GET").toUpperCase(),
    origin: one(headers.origin),
    secFetchSite: one(headers["sec-fetch-site"]),
    secFetchMode: one(headers["sec-fetch-mode"]),
    secFetchDest: one(headers["sec-fetch-dest"]),
    isUpgrade: (one(headers.upgrade) ?? "").toLowerCase() === "websocket",
    credentialed: one(headers.cookie) !== null,
  };
}

/** The shape of a Fetch `Request` this module needs (Next.js route handlers, middleware). */
export interface FetchRequestLike {
  method: string;
  headers: { get(name: string): string | null };
}

/**
 * `X-Forwarded-Method` is deliberately NOT read here. Only Caddy's `forward_auth` sets it, and only
 * in front of the vm-agent; on a Fetch server it is a header any client can send, and honouring it
 * would let a POST call itself a GET and slip past the "no Origin" rule.
 */
export function fetchRequestFacts(req: FetchRequestLike): RequestFacts {
  const h = req.headers;
  return {
    method: (req.method ?? "GET").toUpperCase(),
    origin: h.get("origin"),
    secFetchSite: h.get("sec-fetch-site"),
    secFetchMode: h.get("sec-fetch-mode"),
    secFetchDest: h.get("sec-fetch-dest"),
    isUpgrade: (h.get("upgrade") ?? "").toLowerCase() === "websocket",
    credentialed: h.get("cookie") !== null,
  };
}

/**
 * The origin this request was actually addressed to. Used as the expected origin on a deployment
 * whose hostname we do not know ahead of time — every Vercel preview has its own, and a dev tunnel
 * gets a new one each time.
 *
 * `Host` ONLY, never `X-Forwarded-Host`. `Host` is a forbidden header name, so a page cannot choose
 * it: whatever is here is the host the browser really connected to, which makes "the Origin matches
 * the host you asked for" a sound same-origin test. `X-Forwarded-Host` is an ordinary header any
 * client can send, and reading it would let a caller name its own origin and be believed wherever a
 * proxy in front of us does not overwrite it — the value is fed straight into an allowlist, so that
 * is a hole, not a convenience. Verified: Vercel and a cloudflared tunnel both put the public host
 * in `Host` (cloudflared sends no `X-Forwarded-Host` at all), so nothing needed it.
 *
 * `X-Forwarded-Proto` is still read, because a tunnel terminates TLS and talks http to us. It is
 * forgeable too, but it can only pick a scheme, and the wrong one simply fails to match the Origin
 * the browser sent — it can lock us out, never let somebody in.
 */
export function requestOrigin(req: FetchRequestLike): string | null {
  const h = req.headers;
  const host = h.get("host");
  if (!host) return null;
  const proto = (h.get("x-forwarded-proto") ?? "https").split(",")[0]?.trim() || "https";
  return normalizeOrigin(`${proto}://${host}`);
}

/* ------------------------------------------------------------------- cookie tossing ----- */

/**
 * Every value a `Cookie` header carries for one name, in the order the browser sent them.
 *
 * There is normally exactly one. More than one means somebody set the same name at a different
 * `Domain` or `Path` — the "cookie tossing" a sibling host can do while boxes and the console share
 * a registrable domain. The browser gives no way to tell which is which, and the order is not
 * something we may rely on, so the only safe reading of two is "none".
 */
export function cookieValues(header: string | null | undefined, name: string): string[] {
  if (!header) return [];
  const out: string[] = [];
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    if (trimmed.slice(0, eq) !== name) continue;
    out.push(trimmed.slice(eq + 1));
  }
  return out;
}

export interface CookieReading {
  /** The single value, or null when there was none — or more than one. */
  value: string | null;
  /** True when the header carried this name more than once. Worth a log line: it is an attack. */
  duplicated: boolean;
}

/**
 * Read a cookie that must appear exactly once. A duplicate is refused rather than resolved: a
 * shadowed session is a denial of service, and guessing which copy is ours would turn it into
 * something worse.
 *
 * A `__Host-` cookie cannot be tossed at all (the prefix forbids `Domain`, and the browser will not
 * store one that breaks the rule), so this is for the cookies that cannot carry that prefix — and
 * it costs nothing to use it for the ones that can.
 */
export function readUniqueCookie(header: string | null | undefined, name: string): CookieReading {
  const values = cookieValues(header, name);
  if (values.length === 1) return { value: values[0] ?? null, duplicated: false };
  return { value: null, duplicated: values.length > 1 };
}
