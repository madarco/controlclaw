/**
 * Reading a failed Google connection (google-connect-error.ts).
 * Run: npx tsx --test "app/(google)/lib/google-connect-error.test.ts"
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { googleConnectFailureHeadline, latestFailedConnect, parseGoogleConnectError, safeConsoleUrl } from "./google-connect-error";
import type { GoogleChangeView, GoogleView } from "./google.schema";

/** The message a real connect failed with on prod (2026-09), as the firewall wrote it. */
const PROD =
  "This Google account cannot use everything you asked for. " +
  "Calendar: Google Calendar API has not been used in project 309689410851 before or it is disabled. " +
  "Enable it by visiting https://console.developers.google.com/apis/api/calendar-json.googleapis.com/overview?project=309689410851 then retry. " +
  "Contacts: People API has not been used in project 309689410851 before or it is disabled. " +
  "Enable it by visiting https://console.developers.google.com/apis/api/people.googleapis.com/overview?project=309689410851 then retry.";

test("the prod message splits into one refusal per service, each with its API and link", () => {
  const f = parseGoogleConnectError(PROD);
  assert.equal(f.kind, "services");
  if (f.kind !== "services") return;
  assert.deepEqual(
    f.refusals.map((r) => [r.service, r.serviceName, r.api]),
    [
      ["calendar", "Calendar", "Google Calendar API"],
      ["contacts", "Contacts", "People API"],
    ],
  );
  assert.equal(f.refusals[0].enableUrl, "https://console.developers.google.com/apis/api/calendar-json.googleapis.com/overview?project=309689410851");
  assert.equal(f.refusals[1].enableUrl, "https://console.developers.google.com/apis/api/people.googleapis.com/overview?project=309689410851");
  // The sentence keeps what Google said and loses the link, which is a button now.
  assert.equal(f.refusals[0].reason, "Google Calendar API has not been used in project 309689410851 before or it is disabled.");
  assert.ok(!f.refusals[1].reason.includes("http"));
});

test("one refused service, and the headline counts against what was picked", () => {
  const one = parseGoogleConnectError(
    "This Google account cannot use everything you asked for. Gmail: Gmail API has not been used in project 1 before or it is disabled. Enable it by visiting https://console.cloud.google.com/apis/api/gmail.googleapis.com/overview?project=1 then retry.",
  );
  assert.equal(one.kind, "services");
  if (one.kind !== "services") return;
  assert.equal(one.refusals[0].enableUrl, "https://console.cloud.google.com/apis/api/gmail.googleapis.com/overview?project=1");
  assert.equal(googleConnectFailureHeadline(one, 3), "Google refused 1 of the services you picked");
  assert.equal(googleConnectFailureHeadline(one, 1), "Google refused the service you picked");
  const two = parseGoogleConnectError(PROD);
  assert.equal(googleConnectFailureHeadline(two, 4), "Google refused 2 of the services you picked");
  assert.equal(googleConnectFailureHeadline(two, 2), "Google refused all 2 services you picked");
  assert.equal(googleConnectFailureHeadline(two, null), "Google refused 2 of the services you picked");
});

test("a link to anywhere but Google's console is not offered", () => {
  for (const url of [
    "https://evil.example.com/apis/api/gmail.googleapis.com/overview",
    "http://console.developers.google.com/apis/api/gmail.googleapis.com/overview",
    "https://console.developers.google.com.evil.com/x",
    "https://user:pw@console.cloud.google.com/x",
    "javascript:alert(1)",
  ]) {
    assert.equal(safeConsoleUrl(url), null, url);
    const f = parseGoogleConnectError(`This Google account cannot use everything you asked for. Drive: Google Drive API is off. Enable it by visiting ${url} then retry.`);
    assert.equal(f.kind, "services");
    if (f.kind === "services") assert.equal(f.refusals[0].enableUrl, null, url);
  }
});

test("a refusal with no link still names the service, and the API when Google does", () => {
  const f = parseGoogleConnectError("This Google account cannot use everything you asked for. Sheets: Request had insufficient authentication scopes.");
  assert.equal(f.kind, "services");
  if (f.kind !== "services") return;
  assert.deepEqual(f.refusals[0], { service: "sheets", serviceName: "Sheets", api: null, enableUrl: null, reason: "Request had insufficient authentication scopes." });
});

test("Sheets refused over the Drive API says Drive API, because that is the switch", () => {
  const f = parseGoogleConnectError(
    "This Google account cannot use everything you asked for. Sheets: Google Drive API has not been used in project 9 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/drive.googleapis.com/overview?project=9 then retry.",
  );
  assert.equal(f.kind === "services" && f.refusals[0].api, "Google Drive API");
});

test("anything else is shown as it is", () => {
  for (const text of [
    "The Google sign-in was cancelled.",
    "Google refused this connection: invalid_client",
    "This Google account cannot use everything you asked for. Something we do not know about.",
    "",
  ]) {
    assert.deepEqual(parseGoogleConnectError(text), { kind: "raw", text });
  }
  assert.deepEqual(parseGoogleConnectError(null), { kind: "raw", text: "" });
  assert.equal(googleConnectFailureHeadline({ kind: "raw", text: "x" }, 2), "Your last attempt to connect didn’t work");
});

// ---- which attempt to show ----

const at = (min: number) => new Date(Date.parse("2026-09-26T10:00:00Z") + min * 60_000).toISOString();

function change(over: Partial<GoogleChangeView>): GoogleChangeView {
  return {
    id: "c",
    kind: "connect",
    summary: "",
    status: "failed",
    authorizeUrl: null,
    sentVia: null,
    attemptsLeft: null,
    expiresAt: null,
    error: PROD,
    tofu: false,
    createdAt: at(0),
    stuck: false,
    request: null,
    ...over,
  };
}

function view(over: Partial<GoogleView>): GoogleView {
  return { account: null, agents: [], firewallReady: true, firewallSupportsGoogle: true, openChange: null, recent: [], canManage: true, redirectUri: "x", ...over };
}

const ACCOUNT: NonNullable<GoogleView["account"]> = {
  id: "a",
  accountLabel: "a@b.c",
  services: ["gmail"],
  scopes: [],
  gmailScope: "read-send",
  driveScope: "readonly",
  audience: "internal",
  clientId: null,
  projectId: null,
  state: "active",
  lastError: null,
  updatedAt: at(0),
};

test("the newest connect attempt is shown when it failed", () => {
  const failed = change({ id: "f", createdAt: at(5) });
  assert.equal(latestFailedConnect(view({ recent: [failed, change({ id: "old", status: "applied", createdAt: at(1) })] }))?.id, "f");
  // Other kinds of change do not count as attempts, newer or not.
  assert.equal(latestFailedConnect(view({ recent: [change({ id: "g", kind: "grant", status: "applied", createdAt: at(9) }), failed] }))?.id, "f");
});

test("a newer attempt hides it, in flight or settled", () => {
  const failed = change({ id: "f", createdAt: at(5) });
  assert.equal(latestFailedConnect(view({ recent: [failed], openChange: change({ id: "n", status: "awaiting_authorization", createdAt: at(6) }) })), null);
  assert.equal(latestFailedConnect(view({ recent: [change({ id: "n", status: "cancelled", createdAt: at(6) }), failed] })), null);
  // The one this tab just started, before the server has it.
  assert.equal(latestFailedConnect(view({ recent: [failed] }), change({ id: "t", status: "queued", createdAt: at(7) })), null);
});

test("an account connected after the failure hides it; one from before does not", () => {
  const failed = change({ id: "f", kind: "reconnect", createdAt: at(5) });
  assert.equal(latestFailedConnect(view({ recent: [failed], account: { ...ACCOUNT, updatedAt: at(6) } })), null);
  assert.equal(latestFailedConnect(view({ recent: [failed], account: { ...ACCOUNT, updatedAt: at(1) } }))?.id, "f");
  assert.equal(latestFailedConnect(view({ recent: [] })), null);
});

test("a partial grant names what Google granted and what is missing", () => {
  const failure = parseGoogleConnectError(
    "Google granted only read Gmail. Missing: send email from Gmail. Connect again and leave every permission ticked on Google's screen.",
  );
  assert.deepEqual(failure, { kind: "missing", granted: ["read Gmail"], missing: ["send email from Gmail"] });
  assert.equal(googleConnectFailureHeadline(failure, 1), "Google didn’t grant everything you asked for");
  assert.deepEqual(
    parseGoogleConnectError("Google granted only read Gmail, see Drive files. Missing: send email from Gmail, see and change Calendar. Connect again and leave every permission ticked on Google's screen."),
    { kind: "missing", granted: ["read Gmail", "see Drive files"], missing: ["send email from Gmail", "see and change Calendar"] },
  );
});
