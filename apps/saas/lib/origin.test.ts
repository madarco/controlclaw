/**
 * The console's Origin check (T-68), and the one thing that makes it hold for routes nobody has
 * written yet: the middleware matcher.
 *
 * Run: npx tsx --test lib/origin.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { config } from "../proxy";
import { consoleOrigins, guardConsoleRequest } from "./origin";

const CONSOLE = "https://controlclaw.com";
const BOX = "https://claw.vm.controlclaw.com";

function req(init: { path?: string; method?: string; headers?: Record<string, string> } = {}): Request {
  const headers = new Headers({ host: "controlclaw.com", ...(init.headers ?? {}) });
  return new Request(`${CONSOLE}${init.path ?? "/api/rpc/vm/stop"}`, { method: init.method ?? "POST", headers });
}

const SESSION = "__Host-cc.session_token=whatever";

test("a POST from the console itself is allowed", () => {
  assert.equal(guardConsoleRequest(req({ headers: { origin: CONSOLE, cookie: SESSION } })), null);
});

test("a POST from an agent box is refused, though it is the same site", () => {
  const res = guardConsoleRequest(req({ headers: { origin: BOX, cookie: SESSION, "sec-fetch-site": "same-site" } }));
  assert.equal(res?.status, 403);
});

test("a POST from another site entirely is refused", () => {
  assert.equal(guardConsoleRequest(req({ headers: { origin: "https://evil.example", cookie: SESSION } }))?.status, 403);
  assert.equal(
    guardConsoleRequest(req({ headers: { origin: CONSOLE, cookie: SESSION, "sec-fetch-site": "cross-site" } }))?.status,
    403,
  );
});

test("a POST with cookies and no Origin at all is refused", () => {
  assert.equal(guardConsoleRequest(req({ headers: { cookie: SESSION } }))?.status, 403);
});

test("a box callback carries no cookie, so it is left to its own bearer token", () => {
  const callback = req({ path: "/api/vm-agent/ready", headers: { authorization: "Bearer ey..." } });
  assert.equal(guardConsoleRequest(callback), null);
  // The Stripe webhook and Inngest are the same shape: signed, and no browser credentials.
  assert.equal(guardConsoleRequest(req({ path: "/api/payments/webhook", headers: { "stripe-signature": "t=1,v1=x" } })), null);
});

test("a read is left to the same-origin policy", () => {
  assert.equal(guardConsoleRequest(req({ method: "GET", headers: { cookie: SESSION } })), null);
  assert.equal(guardConsoleRequest(req({ method: "GET", headers: { cookie: SESSION, origin: BOX } }))?.status, 403);
});

test("the refusal says what it is without echoing anything the caller chose", async () => {
  const res = guardConsoleRequest(req({ path: "/api/teams?name=<script>", headers: { origin: BOX, cookie: SESSION } }));
  const body = (await res!.json()) as { code: string; error: string };
  assert.equal(body.code, "bad_origin");
  assert.ok(!body.error.includes("script"), body.error);
});

test("the origin the browser addressed is allowed, so every preview deployment works", () => {
  const preview = new Request("https://whatever.vercel.app/api/rpc/x", {
    method: "POST",
    headers: { host: "whatever.vercel.app", origin: "https://whatever.vercel.app", cookie: SESSION },
  });
  assert.ok(consoleOrigins(preview).includes("https://whatever.vercel.app"));
  assert.equal(guardConsoleRequest(preview), null);
  // A tunnel in front of it puts the public host in `Host` and only the scheme in a forwarded
  // header, which is what this reads.
  const tunnelled = new Request("http://internal/api/rpc/x", {
    method: "POST",
    headers: { host: "tunnel.trycloudflare.com", "x-forwarded-proto": "https", origin: "https://tunnel.trycloudflare.com", cookie: SESSION },
  });
  assert.equal(guardConsoleRequest(tunnelled), null);
});

/**
 * The allowlist is built from `Host`, which a page cannot set. Naming yourself in
 * `X-Forwarded-Host` buys nothing — otherwise any box could vouch for its own Origin here.
 */
test("a box cannot add itself to the allowlist with X-Forwarded-Host", () => {
  const forged = new Request(`${CONSOLE}/api/teams`, {
    method: "POST",
    headers: { host: "controlclaw.com", "x-forwarded-host": BOX.replace("https://", ""), origin: BOX, cookie: SESSION },
  });
  assert.equal(guardConsoleRequest(forged)?.status, 403);
});

/**
 * The way somebody arrives: the magic link in their mail client, Stripe's success_url, a link a
 * colleague sent. Cross-site GET navigations with no Origin, in a browser that may well still hold
 * a console cookie. Refusing those breaks sign-in for a returning user while letting a cold browser
 * through, which looks like "login works sometimes".
 */
test("a cross-site top-level navigation is somebody arriving, and is let through", () => {
  const arriving = (path: string) =>
    new Request(`${CONSOLE}${path}`, {
      method: "GET",
      headers: {
        host: "controlclaw.com",
        cookie: SESSION,
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    });
  for (const path of ["/api/auth/magic-link/verify?token=x", "/api/payments/checkout?session_id=y", "/dashboard", "/settings/billing"]) {
    assert.equal(guardConsoleRequest(arriving(path)), null, path);
  }
});

/**
 * The T-68 regression: a magic link clicked in Gmail was refused as "cross_site". A navigation GET
 * is not state-changing, so neither a missing Origin nor one naming the mail client may refuse it.
 */
test("a magic link clicked in Gmail is let through, with or without an Origin", () => {
  const gmailClick = (extra: Record<string, string> = {}) =>
    new Request(`${CONSOLE}/api/auth/magic-link/verify?token=abc&callbackURL=%2Fdashboard`, {
      method: "GET",
      headers: {
        host: "controlclaw.com",
        cookie: SESSION,
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
        "sec-fetch-user": "?1",
        ...extra,
      },
    });
  assert.equal(guardConsoleRequest(gmailClick()), null);
  assert.equal(guardConsoleRequest(gmailClick({ origin: "https://mail.google.com" })), null);
  assert.equal(guardConsoleRequest(gmailClick({ origin: "null" })), null);
  // The other links people follow from email or from a provider land the same way.
  for (const path of ["/api/auth/verify-email?token=x", "/api/auth/reset-password/x?callbackURL=%2Freset", "/api/auth/callback/google?code=x&state=y"]) {
    const nav = new Request(`${CONSOLE}${path}`, {
      method: "GET",
      headers: { host: "controlclaw.com", cookie: SESSION, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", origin: "https://accounts.google.com" },
    });
    assert.equal(guardConsoleRequest(nav), null, path);
  }
});

/**
 * What production actually refused (Vercel log, 2026-09-26, three clicks in six seconds):
 *
 *   [origin] GET /api/auth/verify-email: refused a cross-site request
 *   (site=cross-site mode=navigate dest=empty origin=absent)
 *
 * The owner's browser already held a console cookie and sent `Sec-Fetch-Dest: empty` on the
 * click, not `document`. Every link we send by email, and every hop of the redirect after it,
 * must land with that header set.
 */
test("an emailed link arriving with Sec-Fetch-Dest: empty is let through (the production refusal)", () => {
  const headers = { host: "controlclaw.com", cookie: SESSION, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "empty" };
  for (const path of [
    "/api/auth/verify-email?token=x&callbackURL=%2F",
    "/api/auth/magic-link/verify?token=x&callbackURL=%2Fdashboard",
    "/api/auth/reset-password/x?callbackURL=%2Freset-password",
    // The redirect hops after verification: callbackURL `/`, then wherever that sends you.
    "/",
    "/dashboard",
  ]) {
    assert.equal(guardConsoleRequest(new Request(`${CONSOLE}${path}`, { method: "GET", headers })), null, path);
  }
  // The same headers on a POST are a cross-site form, and are refused.
  const post = new Request(`${CONSOLE}/api/auth/verify-email?token=x`, { method: "POST", headers });
  assert.equal(guardConsoleRequest(post)?.status, 403);
});

test("a cross-site POST to the same path is still refused", () => {
  const post = new Request(`${CONSOLE}/api/auth/magic-link/verify?token=abc`, {
    method: "POST",
    headers: {
      host: "controlclaw.com",
      cookie: SESSION,
      origin: "https://mail.google.com",
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    },
  });
  assert.equal(guardConsoleRequest(post)?.status, 403);
  // With no Origin at all, and dressed as a navigation: still a POST, still refused.
  const bare = new Request(`${CONSOLE}/api/teams`, {
    method: "POST",
    headers: { host: "controlclaw.com", cookie: SESSION, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
  });
  assert.equal(guardConsoleRequest(bare)?.status, 403);
});

test("a cross-site POST navigation is still refused, and so is a framed one", () => {
  const nav = { host: "controlclaw.com", cookie: SESSION, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" };
  const post = new Request(`${CONSOLE}/api/teams`, { method: "POST", headers: { ...nav, "sec-fetch-dest": "document", origin: "https://evil.example" } });
  assert.equal(guardConsoleRequest(post)?.status, 403);
  const framed = new Request(`${CONSOLE}/dashboard`, { method: "GET", headers: { ...nav, "sec-fetch-dest": "iframe" } });
  assert.equal(guardConsoleRequest(framed)?.status, 403);
});

test("a POST cannot call itself a GET with X-Forwarded-Method", () => {
  const forged = new Request(`${CONSOLE}/api/teams`, {
    method: "POST",
    headers: { host: "controlclaw.com", cookie: SESSION, "x-forwarded-method": "GET" },
  });
  assert.equal(guardConsoleRequest(forged)?.status, 403);
});

/**
 * The reason this is structural rather than a checklist: the check runs in the middleware, so a
 * route added next month is covered without anybody remembering. If `/api` is ever excluded from
 * the matcher again, every state-changing console route loses its Origin check at once — so that is
 * what this asserts, not the presence of a call in any particular file.
 */
test("the middleware matcher still covers every API route", () => {
  const matchers = config.matcher;
  assert.equal(matchers.length, 1);
  const pattern = new RegExp(`^${matchers[0]}$`);
  for (const path of [
    "/api/rpc/vm/stop",
    "/api/teams",
    "/api/profile/avatar",
    "/api/vm-agent/ready",
    "/api/auth/sign-in/email",
    "/api/some/route/nobody/has/written/yet",
    "/dashboard/agents",
  ]) {
    assert.ok(pattern.test(path), path);
  }
});
