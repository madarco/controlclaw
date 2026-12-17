/**
 * Unit tests for the pure Google account logic (no DB calls).
 * Run: npx tsx "app/(google)/lib/google.test.ts"
 */
import assert from "node:assert/strict";
import {
  audienceExpires,
  connectGoogleInputSchema,
  googleClientIdSchema,
  googleProjectIdSchema,
  googleServiceName,
  googleAgentNeedsPush,
  googleServiceRow,
  googleStatusLine,
  parseOauthClientJson,
  redirectUriMissing,
  GOOGLE_SERVICE_CATALOG,
  agentStatusError,
  type GoogleAccountView,
  type GoogleAgentView,
  type GoogleView,
} from "./google.schema";

let fails = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name}: ${(e as Error).message}`);
  }
};

const CLIENT_ID = "1234567890-abcdefghijklmnop.apps.googleusercontent.com";

function connectInput(over: Record<string, unknown> = {}) {
  return { clientId: CLIENT_ID, clientSecret: "GOCSPX-secret", services: ["gmail"], audience: "external_production", ...over };
}

console.log("google account (control plane)");

t("a client id is recognised, and something that merely ends in the domain is not", () => {
  assert.equal(googleClientIdSchema.safeParse(CLIENT_ID).success, true);
  assert.equal(googleClientIdSchema.safeParse("1234567890.apps.googleusercontent.com").success, true, "older projects hand out the bare form");
  // The one that matters: a lookalike host must not pass.
  assert.equal(googleClientIdSchema.safeParse("1234567890.apps.googleusercontent.com.evil.test").success, false);
  assert.equal(googleClientIdSchema.safeParse("not-a-client").success, false);
  // And the message says where to find the real one rather than "invalid".
  const failed = googleClientIdSchema.safeParse("nope");
  assert.match(failed.success ? "" : failed.error.issues[0].message, /apps\.googleusercontent\.com/);
});

t("a project id follows Google's own rule", () => {
  assert.equal(googleProjectIdSchema.safeParse("acme-agents").success, true);
  assert.equal(googleProjectIdSchema.safeParse("ACME").success, false, "uppercase is not allowed");
  assert.equal(googleProjectIdSchema.safeParse("ab").success, false, "too short");
  assert.equal(googleProjectIdSchema.safeParse("acme-").success, false, "may not end in a hyphen");
});

t("the project is optional, because a wrong one is worse than none", () => {
  assert.equal(connectGoogleInputSchema.safeParse(connectInput()).success, true, "absent is fine");
  assert.equal(connectGoogleInputSchema.safeParse(connectInput({ projectId: "" })).success, true, "and so is empty");
  assert.equal(connectGoogleInputSchema.safeParse(connectInput({ projectId: "Not A Project" })).success, false);
});

t("a connection has to cover at least one service", () => {
  const empty = connectGoogleInputSchema.safeParse(connectInput({ services: [] }));
  assert.equal(empty.success, false);
  assert.match(empty.success ? "" : empty.error.issues[0].message, /at least one/);
});

t("the defaults are the narrow ones: an agent that triages mail cannot delete it", () => {
  const parsed = connectGoogleInputSchema.parse(connectInput());
  assert.equal(parsed.gmailScope, "read-send");
  assert.equal(parsed.driveScope, "readonly");
  assert.deepEqual(parsed.vmIds, []);
});

t("only an app still in Testing is warned about", () => {
  assert.equal(audienceExpires("external_testing"), true);
  assert.equal(audienceExpires("external_production"), false);
  assert.equal(audienceExpires("internal"), false);
});

t("every service in the catalog names the API a customer has to enable", () => {
  assert.equal(GOOGLE_SERVICE_CATALOG.length, 6);
  for (const s of GOOGLE_SERVICE_CATALOG) {
    assert.match(s.api, /API$/, `${s.id} should name its Google API`);
    assert.ok(s.blurb.length > 10, `${s.id} should say what it is for`);
    assert.equal(googleServiceName(s.id), s.name);
  }
});

t("a box with no gog is told to update, and anything else is not", () => {
  // `callVmAgent` throws `Agent error <status>: <body>`; the 501 is the one with a different fix.
  assert.match(agentStatusError(new Error('Agent error 501: {"error":"This agent does not have gog yet. Update it."}')), /Update it/);
  assert.match(agentStatusError(new Error("fetch failed")), /didn’t answer/);
  assert.match(agentStatusError(new Error("Agent error 500: boom")), /didn’t answer/);
  // Not a substring match on "501": a 5010 or a body mentioning 501 must not read as one.
  assert.match(agentStatusError(new Error("Agent error 502: upstream said 501")), /didn’t answer/);
});

// ---- the OAuth client file ----

const REDIRECT = "https://controlclaw.com/oauth/callback";

function clientJson(over: Record<string, unknown> = {}, key = "web") {
  return JSON.stringify({
    [key]: {
      client_id: CLIENT_ID,
      project_id: "acme-agents",
      auth_uri: "https://accounts.google.com/o/oauth2/auth",
      token_uri: "https://oauth2.googleapis.com/token",
      client_secret: "GOCSPX-secret",
      redirect_uris: [REDIRECT],
      ...over,
    },
  });
}

t("the client file gives up the three fields the form needs", () => {
  const parsed = parseOauthClientJson(clientJson());
  assert.ok(typeof parsed !== "string", String(parsed));
  assert.equal(parsed.clientId, CLIENT_ID);
  assert.equal(parsed.clientSecret, "GOCSPX-secret");
  assert.equal(parsed.projectId, "acme-agents");
  assert.deepEqual(parsed.redirectUris, [REDIRECT]);
});

t("a Desktop client is refused with the reason, not a blank form", () => {
  // `installed` instead of `web`. It has no registered redirect URI, so this flow cannot use it,
  // and it is one click away from the right one in the Cloud console.
  const parsed = parseOauthClientJson(clientJson({}, "installed"));
  assert.match(String(parsed), /Web application/);
});

t("a service account key is named for what it is, since it is the other Google credential we take", () => {
  const key = JSON.stringify({ type: "service_account", client_email: "a@b.iam.gserviceaccount.com", private_key: "PRIVATE KEY" });
  assert.match(String(parseOauthClientJson(key)), /service account key/);
  assert.match(String(parseOauthClientJson(key)), /Drive folders/);
});

t("a file that is not JSON, or not a client at all, says where to get one", () => {
  assert.match(String(parseOauthClientJson("not json")), /APIs & Services/);
  assert.match(String(parseOauthClientJson("{}")), /isn’t an OAuth client file/);
  // `JSON.parse("null")` succeeds, so this one reaches the body rather than the catch. It threw
  // there, and the caller is a drop handler that awaits nothing: the drop did nothing at all.
  assert.match(String(parseOauthClientJson("null")), /isn’t an OAuth client file/);
  assert.match(String(parseOauthClientJson("[]")), /isn’t an OAuth client file/);
  assert.match(String(parseOauthClientJson("7")), /isn’t an OAuth client file/);
});

t("a client with no secret is the wrong download, and says so", () => {
  assert.match(String(parseOauthClientJson(clientJson({ client_secret: "" }))), /client_secret/);
});

t("a client id that is not one is refused rather than filled in", () => {
  assert.match(String(parseOauthClientJson(clientJson({ client_id: "nope" }))), /client_id/);
});

t("a token_uri that is not Google's is refused", () => {
  assert.match(String(parseOauthClientJson(clientJson({ token_uri: "https://evil.example/token" }))), /isn’t Google’s/);
});

t("a project id that is not one is dropped rather than filled into a field that would refuse it", () => {
  const parsed = parseOauthClientJson(clientJson({ project_id: "Not A Project" }));
  assert.ok(typeof parsed !== "string");
  assert.equal(parsed.projectId, "");
});

t("the missing redirect URI is caught here rather than by Google two screens later", () => {
  const ok = parseOauthClientJson(clientJson());
  const other = parseOauthClientJson(clientJson({ redirect_uris: ["https://elsewhere.test/oauth/callback"] }));
  const none = parseOauthClientJson(clientJson({ redirect_uris: [] }));
  assert.ok(typeof ok !== "string" && typeof other !== "string" && typeof none !== "string");
  assert.equal(redirectUriMissing(ok, REDIRECT), false);
  assert.equal(redirectUriMissing(other, REDIRECT), true);
  assert.equal(redirectUriMissing(none, REDIRECT), true, "a client with none registered will be refused too");
});

// ---- what the card and the page both say ----

const ACCOUNT: GoogleAccountView = {
  id: "a1",
  accountLabel: "agents@acme.com",
  services: ["gmail", "calendar"],
  scopes: [],
  gmailScope: "read-send",
  driveScope: "readonly",
  audience: "external_production",
  clientId: CLIENT_ID,
  projectId: null,
  state: "active",
  lastError: null,
  updatedAt: "2026-09-25T10:00:00.000Z",
};

function view(over: Partial<GoogleView> = {}): GoogleView {
  return {
    account: ACCOUNT,
    agents: [
      { vmId: "v1", name: "one", displayName: null, status: "running", granted: true, gogVersion: "0.41.0", hasPlaceholder: true, lastError: null, reportedAt: null, pushing: false },
      { vmId: "v2", name: "two", displayName: null, status: "running", granted: false, gogVersion: null, hasPlaceholder: false, lastError: null, reportedAt: null, pushing: false },
    ],
    firewallReady: true,
    firewallSupportsGoogle: true,
    openChange: null,
    recent: [],
    canManage: true,
    redirectUri: REDIRECT,
    ...over,
  };
}

t("the status line counts the grants, and leads with the refusal when there is one", () => {
  assert.deepEqual(googleStatusLine(view()), { text: "1 of 2 agents can use it", tone: "allow" });
  assert.deepEqual(googleStatusLine(view({ account: null })), { text: "No Google account connected", tone: "muted" });
  assert.equal(googleStatusLine(view({ account: { ...ACCOUNT, state: "pending" } })).tone, "ask");
  const failed = googleStatusLine(view({ account: { ...ACCOUNT, state: "failed", lastError: "Token has been expired or revoked" } }));
  assert.equal(failed.tone, "block");
  assert.match(failed.text, /expired or revoked/);
});

t("a service the account does not cover says it takes a reconnection, because widening does", () => {
  assert.deepEqual(googleServiceRow(ACCOUNT, "gmail"), { on: true, needs: null });
  const off = googleServiceRow(ACCOUNT, "drive");
  assert.equal(off.on, false);
  assert.match(String(off.needs), /Reconnect/);
  // With nothing connected there is nothing to widen yet, and the row says the first step instead.
  assert.match(String(googleServiceRow(null, "gmail").needs), /Connect a Google account/);
  assert.match(String(googleServiceRow({ ...ACCOUNT, state: "removed" }, "gmail").needs), /Connect a Google account/);
});

const agent = (over: Partial<GoogleAgentView> = {}): GoogleAgentView => ({
  vmId: "v1",
  name: "one",
  displayName: null,
  status: "running",
  granted: true,
  gogVersion: "0.41.0",
  hasPlaceholder: true,
  lastError: null,
  reportedAt: "2026-09-26T10:00:00.000Z",
  pushing: false,
  ...over,
});

t("Retry is offered to a granted box that has not got the account, and to nobody else (T-64)", () => {
  assert.equal(googleAgentNeedsPush(agent()), false, "granted and holding it: nothing to do");
  assert.equal(googleAgentNeedsPush(agent({ hasPlaceholder: false })), true, "it answered, and it does not have it");
  assert.equal(googleAgentNeedsPush(agent({ lastError: "This agent didn’t answer. Check that it’s running." })), true, "a failed push");
  // The one that would put a button next to every row: a box nobody has asked yet reads as
  // `hasPlaceholder: false` only because there is no answer, not because it said no.
  assert.equal(googleAgentNeedsPush(agent({ hasPlaceholder: false, reportedAt: null })), false, "never reported is not the same as does not have it");
  // And it is never offered for an agent that was not given the account: the push would be a way
  // to grant one with no confirmation code.
  assert.equal(googleAgentNeedsPush(agent({ granted: false, hasPlaceholder: false })), false);
  assert.equal(googleAgentNeedsPush(agent({ granted: false, lastError: "whatever" })), false);
});

console.log(fails === 0 ? "\nall google control-plane tests passed" : `\n${fails} failed`);
process.exit(fails === 0 ? 0 : 1);
