import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkOrigin,
  cookieValues,
  fetchRequestFacts,
  isStateChanging,
  nodeRequestFacts,
  normalizeOrigin,
  readUniqueCookie,
  requestOrigin,
  type RequestFacts,
} from "./index.js";

const BOX = "https://claw.vm.controlclaw.com";
const OTHER_BOX = "https://evil.vm.controlclaw.com";
const CONSOLE = "https://controlclaw.com";

function facts(over: Partial<RequestFacts> = {}): RequestFacts {
  return {
    method: "POST",
    origin: BOX,
    secFetchSite: "same-origin",
    secFetchMode: "cors",
    secFetchDest: "empty",
    isUpgrade: false,
    credentialed: true,
    ...over,
  };
}

test("the box's own page is allowed", () => {
  assert.deepEqual(checkOrigin(facts(), { allowed: [BOX] }), { ok: true });
});

test("another box on the same site is refused — this is the whole point", () => {
  const verdict = checkOrigin(facts({ origin: OTHER_BOX, secFetchSite: "same-site" }), { allowed: [BOX] });
  assert.deepEqual(verdict, { ok: false, reason: "bad_origin", origin: OTHER_BOX });
});

test("the console is refused unless it is on the list", () => {
  assert.equal(checkOrigin(facts({ origin: CONSOLE, secFetchSite: "same-site" }), { allowed: [BOX] }).ok, false);
  assert.equal(checkOrigin(facts({ origin: CONSOLE, secFetchSite: "same-site" }), { allowed: [BOX, CONSOLE] }).ok, true);
});

test("a cross-site request is refused whatever its Origin claims", () => {
  const verdict = checkOrigin(facts({ origin: BOX, secFetchSite: "cross-site" }), { allowed: [BOX] });
  assert.deepEqual(verdict, { ok: false, reason: "cross_site", origin: BOX });
});

test("a state-changing request with no Origin is refused", () => {
  const verdict = checkOrigin(facts({ origin: null, secFetchSite: null }), { allowed: [BOX] });
  assert.deepEqual(verdict, { ok: false, reason: "missing_origin", origin: null });
});

test("a WebSocket handshake is state-changing however safe its method looks", () => {
  assert.equal(isStateChanging({ method: "GET", isUpgrade: true }), true);
  const verdict = checkOrigin(
    facts({ method: "GET", isUpgrade: true, origin: OTHER_BOX, secFetchSite: "same-site", secFetchMode: "websocket" }),
    { allowed: [BOX] },
  );
  assert.deepEqual(verdict, { ok: false, reason: "bad_origin", origin: OTHER_BOX });
});

test("a WebSocket handshake with no Origin is refused too", () => {
  const verdict = checkOrigin(facts({ method: "GET", isUpgrade: true, origin: null, secFetchSite: null }), { allowed: [BOX] });
  assert.equal(verdict.ok, false);
});

test("a read with no Origin is a navigation or a subresource, and passes", () => {
  assert.deepEqual(checkOrigin(facts({ method: "GET", origin: null, secFetchSite: "same-origin" }), { allowed: [BOX] }), { ok: true });
});

test("a cross-site top-level navigation passes only where it is asked for", () => {
  const nav = facts({ method: "GET", origin: null, secFetchSite: "cross-site", secFetchMode: "navigate", secFetchDest: "document" });
  assert.equal(checkOrigin(nav, { allowed: [BOX] }).ok, false);
  assert.equal(checkOrigin(nav, { allowed: [BOX], allowTopLevelNavigation: true }).ok, true);
});

test("a top-level navigation GET is let through whatever Origin it carries", () => {
  const nav = (origin: string | null) =>
    facts({ method: "GET", origin, secFetchSite: "cross-site", secFetchMode: "navigate", secFetchDest: "document" });
  for (const origin of [null, "https://mail.google.com", OTHER_BOX]) {
    assert.equal(checkOrigin(nav(origin), { allowed: [BOX], allowTopLevelNavigation: true }).ok, true, String(origin));
  }
  const head = facts({ method: "HEAD", origin: "https://mail.google.com", secFetchSite: "cross-site", secFetchMode: "navigate", secFetchDest: "document" });
  assert.equal(checkOrigin(head, { allowed: [BOX], allowTopLevelNavigation: true }).ok, true);
  // A WebSocket handshake is never a navigation, whatever its Fetch Metadata says.
  const upgrade = facts({ method: "GET", isUpgrade: true, origin: OTHER_BOX, secFetchSite: "cross-site", secFetchMode: "navigate", secFetchDest: "document" });
  assert.equal(checkOrigin(upgrade, { allowed: [BOX], allowTopLevelNavigation: true }).ok, false);
  // A framed navigation that names an origin still has to be one we expect.
  const framed = facts({ method: "GET", origin: OTHER_BOX, secFetchSite: "same-site", secFetchMode: "navigate", secFetchDest: "iframe" });
  assert.equal(checkOrigin(framed, { allowed: [BOX], allowTopLevelNavigation: true }).ok, false);
});

test("allowTopLevelNavigation does not re-admit a cross-site POST or a framed page", () => {
  const post = facts({ origin: OTHER_BOX, secFetchSite: "cross-site", secFetchMode: "navigate", secFetchDest: "document" });
  assert.equal(checkOrigin(post, { allowed: [BOX], allowTopLevelNavigation: true }).ok, false);
  const frame = facts({ method: "GET", origin: null, secFetchSite: "cross-site", secFetchMode: "navigate", secFetchDest: "iframe" });
  assert.equal(checkOrigin(frame, { allowed: [BOX], allowTopLevelNavigation: true }).ok, false);
});

/**
 * The header set production refused on 2026-09-26: the owner clicked the email-verification link
 * in their mail, with a console cookie already in the browser. `Sec-Fetch-Dest` was `empty`, not
 * `document`, and the old exemption only knew `document`.
 */
const PROD_VERIFY_CLICK: Partial<RequestFacts> = {
  method: "GET",
  origin: null,
  secFetchSite: "cross-site",
  secFetchMode: "navigate",
  secFetchDest: "empty",
  credentialed: true,
};

test("the verification link as production saw it (navigate, dest empty, cross-site) is let through", () => {
  assert.deepEqual(checkOrigin(facts(PROD_VERIFY_CLICK), { allowed: [BOX], allowTopLevelNavigation: true }), { ok: true });
  // …and so is the next hop of its redirect, which keeps the same Fetch Metadata.
  assert.equal(checkOrigin(facts({ ...PROD_VERIFY_CLICK, method: "HEAD" }), { allowed: [BOX], allowTopLevelNavigation: true }).ok, true);
  // Still only where it is asked for.
  assert.equal(checkOrigin(facts(PROD_VERIFY_CLICK), { allowed: [BOX] }).ok, false);
});

test("a navigation with no Sec-Fetch-Dest is top-level too", () => {
  const nav = facts({ ...PROD_VERIFY_CLICK, secFetchDest: null });
  assert.equal(checkOrigin(nav, { allowed: [BOX], allowTopLevelNavigation: true }).ok, true);
});

test("the wider navigation rule re-admits nothing that changes state or embeds us", () => {
  const policy = { allowed: [BOX], allowTopLevelNavigation: true };
  // A POST that calls itself a navigation (a cross-site form submit) is still refused.
  assert.equal(checkOrigin(facts({ ...PROD_VERIFY_CLICK, method: "POST", origin: OTHER_BOX }), policy).ok, false);
  assert.equal(checkOrigin(facts({ ...PROD_VERIFY_CLICK, method: "POST", origin: null }), policy).ok, false);
  // A fetch with `dest: empty` is `mode: cors`/`no-cors`, never navigate: refused cross-site.
  for (const mode of ["cors", "no-cors", "same-origin", null]) {
    assert.equal(checkOrigin(facts({ ...PROD_VERIFY_CLICK, secFetchMode: mode }), policy).ok, false, String(mode));
  }
  // A WebSocket handshake is never a navigation.
  assert.equal(checkOrigin(facts({ ...PROD_VERIFY_CLICK, isUpgrade: true }), policy).ok, false);
  // Being loaded inside another page is not a top-level navigation, whatever the element.
  for (const dest of ["iframe", "frame", "fencedframe", "embed", "object"]) {
    assert.equal(checkOrigin(facts({ ...PROD_VERIFY_CLICK, secFetchDest: dest }), policy).ok, false, dest);
  }
});

test("a request with no cookie is nobody's credentials to spend", () => {
  const box = facts({ credentialed: false, origin: OTHER_BOX, secFetchSite: "cross-site" });
  assert.deepEqual(checkOrigin(box, { allowed: [BOX] }), { ok: true });
  assert.equal(checkOrigin(box, { allowed: [BOX], uncredentialed: "check" }).ok, false);
});

test("origins are compared after normalisation, and nullish entries are dropped", () => {
  assert.equal(normalizeOrigin("https://Claw.VM.ControlClaw.com:443/whatever"), BOX);
  assert.equal(normalizeOrigin("null"), null);
  assert.equal(normalizeOrigin(""), null);
  assert.equal(checkOrigin(facts({ origin: "https://CLAW.vm.controlclaw.com:443" }), { allowed: [null, undefined, BOX] }).ok, true);
});

test("an empty allowlist refuses every Origin rather than passing everything", () => {
  assert.equal(checkOrigin(facts(), { allowed: [null, undefined] }).ok, false);
});

test("a port that is not the default is part of the origin", () => {
  assert.equal(checkOrigin(facts({ origin: "http://localhost:3000" }), { allowed: ["http://localhost:3000"] }).ok, true);
  assert.equal(checkOrigin(facts({ origin: "http://localhost:3001" }), { allowed: ["http://localhost:3000"] }).ok, false);
});

test("node facts take the real method from X-Forwarded-Method behind forward_auth", () => {
  const f = nodeRequestFacts({
    method: "GET",
    headers: { "x-forwarded-method": "POST", origin: BOX, cookie: "a=b", "sec-fetch-site": "same-origin" },
  });
  assert.equal(f.method, "POST");
  assert.equal(isStateChanging(f), true);
  assert.equal(f.credentialed, true);
  assert.equal(nodeRequestFacts({ method: "get", headers: {} }).method, "GET");
});

test("node facts see a websocket upgrade and a repeated header", () => {
  const f = nodeRequestFacts({ method: "GET", headers: { upgrade: "WebSocket", origin: [BOX, OTHER_BOX] } });
  assert.equal(f.isUpgrade, true);
  assert.equal(f.origin, BOX);
  assert.equal(f.credentialed, false);
});

function fetchReq(headers: Record<string, string>, method = "POST") {
  return { method, headers: new Headers(headers) };
}

test("fetch facts read the same headers", () => {
  const f = fetchRequestFacts(fetchReq({ origin: CONSOLE, cookie: "s=1", "sec-fetch-site": "same-origin" }));
  assert.equal(f.origin, CONSOLE);
  assert.equal(f.credentialed, true);
  assert.equal(f.method, "POST");
});

test("requestOrigin rebuilds the origin the browser addressed, from Host alone", () => {
  assert.equal(requestOrigin(fetchReq({ host: "controlclaw.com" })), CONSOLE);
  assert.equal(requestOrigin(fetchReq({ host: "preview.vercel.app", "x-forwarded-proto": "https,http" })), "https://preview.vercel.app");
  assert.equal(requestOrigin(fetchReq({ host: "localhost:3000", "x-forwarded-proto": "http" })), "http://localhost:3000");
  assert.equal(requestOrigin(fetchReq({})), null);
});

/**
 * `Host` is a forbidden header name and `X-Forwarded-Host` is not, so believing the latter would
 * let a page name its own origin and be trusted wherever the proxy in front of us passes it
 * through. It is ignored outright.
 */
test("a forged X-Forwarded-Host does not widen anything", () => {
  assert.equal(requestOrigin(fetchReq({ host: "controlclaw.com", "x-forwarded-host": "evil.vm.controlclaw.com" })), CONSOLE);
  const facts_ = facts({ origin: OTHER_BOX });
  assert.equal(checkOrigin(facts_, { allowed: [requestOrigin(fetchReq({ host: "controlclaw.com", "x-forwarded-host": "evil.vm.controlclaw.com" }))] }).ok, false);
});

test("a tossed duplicate cookie reads as no cookie at all, and says so", () => {
  assert.deepEqual(readUniqueCookie("__Secure-cc_view=real", "__Secure-cc_view"), { value: "real", duplicated: false });
  assert.deepEqual(readUniqueCookie("__Secure-cc_view=tossed; __Secure-cc_view=real", "__Secure-cc_view"), {
    value: null,
    duplicated: true,
  });
  assert.deepEqual(readUniqueCookie("other=1", "__Secure-cc_view"), { value: null, duplicated: false });
  assert.deepEqual(readUniqueCookie(undefined, "__Secure-cc_view"), { value: null, duplicated: false });
});

test("cookie values are split on the first = only, and a prefix is not a match", () => {
  assert.deepEqual(cookieValues("t=a.b.c; t2=x", "t"), ["a.b.c"]);
  assert.deepEqual(cookieValues("cc_session=1", "session"), []);
  assert.deepEqual(cookieValues("=orphan; t=ok", "t"), ["ok"]);
});
