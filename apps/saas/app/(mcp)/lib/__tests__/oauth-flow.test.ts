import assert from "node:assert/strict";
import { test } from "node:test";
import { authorizeUrlFrom, hostOf, toSearchParams, verifiedHostOf } from "../oauth-flow";
import { ORG_PICK_COOKIE, orgPickCookie, pickedThisSession } from "@/lib/mcp/org-pick";
import { deriveMcpRow } from "@/app/(activity)/lib/derive";

test("restarting authorize drops the signature, better-auth bookkeeping and prompt=login only", () => {
  const params = toSearchParams({
    client_id: "abc",
    redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    scope: "openid cc:read",
    prompt: "login consent",
    sig: "s",
    exp: "1",
    ba_iat: "2",
    ba_param: ["client_id", "scope"],
    state: "x",
  });
  const url = new URL(authorizeUrlFrom(params), "https://controlclaw.com");
  assert.equal(url.pathname, "/api/auth/oauth2/authorize");
  assert.deepEqual([...url.searchParams.keys()].sort(), ["client_id", "prompt", "redirect_uri", "scope", "state"]);
  assert.equal(url.searchParams.get("prompt"), "consent");
  const onlyLogin = new URL(authorizeUrlFrom(toSearchParams({ client_id: "a", prompt: "login" })), "https://x.example");
  assert.equal(onlyLogin.searchParams.has("prompt"), false);
});

test("a client is verified only by an https client id", () => {
  assert.equal(verifiedHostOf("https://claude.ai/oauth/claude-code-client-metadata"), "claude.ai");
  assert.equal(verifiedHostOf("LDTMiNdqKlxkwCelPzEXhoBZhobhqWyw"), null);
  assert.equal(verifiedHostOf("http://evil.example/metadata"), null);
  assert.equal(hostOf("http://127.0.0.1:8976/callback"), "127.0.0.1:8976");
  assert.equal(hostOf("not a url"), null);
});

test("the organization pick counts for exactly one session, and two copies count as none", () => {
  const set = orgPickCookie("session-1");
  assert.match(set, /HttpOnly/);
  assert.match(set, /Max-Age=300/);
  const one = new Headers({ cookie: `a=b; ${ORG_PICK_COOKIE}=session-1` });
  assert.equal(pickedThisSession(one, "session-1"), true);
  assert.equal(pickedThisSession(one, "session-2"), false);
  const two = new Headers({ cookie: `${ORG_PICK_COOKIE}=session-1; ${ORG_PICK_COOKIE}=session-1` });
  assert.equal(pickedThisSession(two, "session-1"), false);
  assert.equal(pickedThisSession(new Headers(), "session-1"), false);
});

test("an MCP Activity row names the tool, the app and the person, never the arguments", () => {
  const row = deriveMcpRow({
    id: "r",
    source: "mcp_call",
    status: "succeeded",
    summary: "agents_list · Marco via Claude",
    detail: { tool: "agents_list", client: "Claude", actor: "Marco", durationMs: 12 },
    occurredAt: new Date("2026-10-05T10:00:00Z"),
    vmName: null,
    vmId: null,
    dedupeKey: "mcp:r",
  } as Parameters<typeof deriveMcpRow>[0]);
  assert.equal(row.message, "agents_list");
  assert.equal(row.source, "Claude");
  assert.equal(row.agent, "Marco");
  assert.equal(row.verdict, "allow");
});
