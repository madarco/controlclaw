import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveNetworkRow } from "./derive";
import { egressRecordSchema } from "./activity-ingest.schema";

const row = (status: string, summary: string, detail: Record<string, unknown>) =>
  deriveNetworkRow({ id: "x", status, summary, detail, occurredAt: new Date(0), vmName: "Ada" });

test("the request the password went into says so first, under Website logins", () => {
  const r = row("allowed", "POST accounts.google.com/v3/signin/_/AccountsSignInUi/data/batchexecute", { host: "accounts.google.com", rule: null, login: "google", swapped: [] });
  assert.equal(r.message, "login google: password put in by the firewall · POST accounts.google.com/v3/signin/_/AccountsSignInUi/data/batchexecute");
  assert.equal(r.source, "Website logins (proxy)");
  assert.equal(r.title, r.message, "the whole line on hover, since a long path is cut");
  assert.equal(r.verdict, "allow");
});

test("the rule that allowed a sign-in stays on the row", () => {
  const r = row("allowed", "POST github.com/session", { host: "github.com", rule: "allow-all", login: "GitHub ops", swapped: [] });
  assert.equal(r.source, "Website logins (allow-all)");
  assert.equal(r.rule, "allow-all");
});

test("a stand-in sent to another site reads as stopped, under Website logins", () => {
  const r = row("blocked", "POST evil.example/collect", { host: "evil.example", rule: "login_tripwire", login: "GitHub ops" });
  assert.equal(r.message, "login GitHub ops: blocked on another site · POST evil.example/collect");
  assert.equal(r.title, "login GitHub ops: blocked, its stand-in was sent to a site that is not the login’s · POST evil.example/collect");
  assert.equal(r.source, "Website logins (tripwire)");
  assert.equal(r.verdict, "block");
});

test("a stand-in on the login's own site, but not on its sign-in page, says so and what to do", () => {
  const r = row("blocked", "POST github.com/acme/repo/issues/1/comments", { host: "github.com", rule: "login_tripwire", login: "GitHub ops", loginWhy: "page" });
  assert.equal(r.message, "login GitHub ops: blocked, not on its sign-in page · POST github.com/acme/repo/issues/1/comments");
  assert.match(r.title ?? "", /add its address to the login\. It is on the firewall page \(Secrets, Website logins, Extra sign-in addresses\)/);
  assert.equal(r.source, "Website logins (tripwire)");
  assert.equal(r.verdict, "block");
  const basic = row("blocked", "GET api.example/items", { host: "api.example", rule: "login_tripwire", login: "API", loginWhy: "basic" });
  assert.equal(basic.message, "login API: blocked, not on its sign-in page · GET api.example/items");
  assert.match(basic.title ?? "", /save the login again as HTTP Basic/);
  assert.match(row("blocked", "POST api.example/form", { host: "api.example", rule: "login_tripwire", login: "API", loginWhy: "header" }).title ?? "", /only put into the HTTP Basic header/);
  const none = row("blocked", "POST shop.example/login", { host: "shop.example", rule: "login_tripwire", login: "Shop", loginWhy: "no_page" });
  assert.equal(none.message, "login Shop: blocked, it has no sign-in page · POST shop.example/login");
  assert.match(none.title ?? "", /it has no sign-in page: add one on the firewall page/);
  const pending = row("blocked", "POST github.com/session", { host: "github.com", rule: "login_tripwire", login: "GitHub ops", loginWhy: "pending" });
  assert.equal(pending.message, "login GitHub ops: blocked, sign-in address not allowed yet · POST github.com/session");
  assert.match(pending.title ?? "", /Tick the address under “Read off the sign-in page”/);
  assert.equal(row("blocked", "POST x.example/login", { host: "x.example", rule: "login_tripwire", login: "X", loginWhy: "http" }).message, "login X: blocked, not https · POST x.example/login");
  assert.match(row("blocked", "POST github.com/session", { host: "github.com", rule: "login_tripwire", login: "G", loginWhy: "expired" }).message, /blocked, sign-in address no longer used/);
  assert.match(row("blocked", "POST github.com/session", { host: "github.com", rule: "login_tripwire", login: "G", loginWhy: "body" }).title ?? "", /the stand-in fills one field/);
  const shape = row("blocked", "POST accounts.google.com/v3/signin/_/AccountsSignInUi/data/batchexecute", { host: "accounts.google.com", rule: "login_tripwire", login: "Google", loginWhy: "body" });
  assert.equal(shape.message, "login Google: blocked, didn’t look like this site’s sign-in · POST accounts.google.com/v3/signin/_/AccountsSignInUi/data/batchexecute");
  assert.match(shape.title ?? "", /the sign-in request didn’t look like this site’s sign-in.*Typed into the page/);
  for (const why of ["page", "pending", "expired", "no_page", "place", "body", "field", "http", "basic", "header", "error", "method"]) assert.equal(egressRecordSchema.parse({ flow_id: "f", ts: 1, host: "github.com", effect: "block", login: "x", login_why: why }).login_why, why);
  assert.equal(egressRecordSchema.parse({ flow_id: "f", ts: 1, host: "github.com", effect: "block", login: "x", login_why: "page" }).login_why, "page");
  assert.equal(egressRecordSchema.parse({ flow_id: "f", ts: 1, host: "github.com", effect: "block", login: "x", login_why: "nonsense" }).login_why, null);
});

test("the firewall's own login records say what happened in plain words", () => {
  const r = row("allowed", "POST controlclaw-logins/use", { host: "controlclaw-logins", rule: "login GitHub ops: handed to the agent", login: "GitHub ops" });
  assert.equal(r.message, "login GitHub ops: handed to the agent");
  assert.equal(r.source, "Website logins");
  assert.equal(r.title, undefined);
});

test("ingest keeps the login name and drops a malformed one rather than the record", () => {
  const ok = egressRecordSchema.parse({ flow_id: "f", ts: 1, host: "github.com", effect: "allow", login: "GitHub ops" });
  assert.equal(ok.login, "GitHub ops");
  const long = egressRecordSchema.parse({ flow_id: "f", ts: 1, host: "github.com", effect: "allow", login: "x".repeat(65) });
  assert.equal(long.login, null);
});
