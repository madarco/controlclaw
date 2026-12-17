import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agentmailInput,
  agentmailSlug,
  agentmailSummary,
  agentmailError,
  defaultAgentMailSenders,
  agentMailStatusLine,
} from "./agentmail.schema";
test("sender defaults keep explicit plus and base addresses; edits can deny everyone", () => {
  assert.deepEqual(
    defaultAgentMailSenders("owner+mail@gmail.com", "owner@gmail.com"),
    ["owner+mail@gmail.com", "owner@gmail.com"],
  );
  assert.deepEqual(
    defaultAgentMailSenders("owner+mail@gmail.com", "owner+mail@gmail.com"),
    ["owner+mail@gmail.com"],
  );
  assert.equal(
    agentmailInput.safeParse({
      action: "senders",
      inboxId: "one@agentmail.to",
      allowedSenders: ["*"],
    }).success,
    false,
  );
  assert.equal(
    agentmailInput.safeParse({
      action: "senders",
      inboxId: "one@agentmail.to",
      allowedSenders: [],
    }).success,
    true,
  );
});
test("signup validates ownership and a shell-safe username", () => {
  assert.equal(agentmailSlug("My Agent #42"), "my-agent-42");
  assert.equal(
    agentmailInput.safeParse({
      action: "signup",
      vmId: "vm",
      humanEmail: "owner@example.com",
      username: "agent;rm",
    }).success,
    false,
  );
  assert.equal(
    agentmailInput.safeParse({ action: "claim", otpCode: "123456" }).success,
    true,
  );
  assert.match(agentmailError("user_exists")!, /existing account/);
  assert.match(agentmailError("username_taken")!, /-assistant/);
});
test("metadata schema strips secrets and rejects arbitrary inbox strings", () => {
  const base = {
    orgId: "org",
    humanEmail: "owner@example.com",
    authType: "clerk",
    status: "active",
    limits: {},
    inboxes: [],
    apiKey: "am_secret",
  };
  assert.equal(
    JSON.stringify(agentmailSummary.parse(base)).includes("am_secret"),
    false,
  );
  assert.equal(
    agentmailSummary.safeParse({
      ...base,
      inboxes: [{ inboxId: "am_secret", vmId: null, status: "active" }],
    }).success,
    false,
  );
});

test("AgentMail activity retains only fixed path segments and request metadata", async () => {
  const { sanitizeAgentMailActivity } =
    await import("@/lib/firewall/agentmail-activity");
  const r = sanitizeAgentMailActivity({
    host: "api.agentmail.to",
    method: "POST",
    path: "/v0/inboxes/private%40agentmail.to/messages/id-secret/reply?api_key=am_key",
    status: 200,
    subject: "secret subject",
    body: "secret mail",
    error: "am_key private@agentmail.to",
    swapped: ["am_key"],
  });
  assert.equal(r.path, "/v0/inboxes/{id}/messages/{id}/reply");
  assert.equal(r.status, 200);
  assert.doesNotMatch(JSON.stringify(r), /private|secret|am_key/);
  assert.equal((r as Record<string, unknown>).rule, "agentmail");
  // The email rules' own words stay, for the per-rule counts: a send let through, a refusal and why.
  const sent = sanitizeAgentMailActivity({ host: "api.agentmail.to", path: "/v0/inboxes/a/messages/send", effect: "allow", email: "sent" });
  assert.equal(sent.email, "sent");
  const refused = sanitizeAgentMailActivity({ host: "api.agentmail.to", path: "/v0/inboxes/a/messages/send", effect: "block", rule: "email", email_reason: "not_allowed" });
  assert.deepEqual([refused.rule, refused.email_reason], ["email", "not_allowed"]);
});

test("the Integrations card's AgentMail status line", () => {
  const active = { status: "active" };
  assert.deepEqual(agentMailStatusLine({ account: null, inboxes: [] }), { text: "Not set up", tone: "muted" });
  assert.equal(agentMailStatusLine({ account: { status: "awaiting_claim" }, inboxes: [] }).tone, "ask");
  assert.deepEqual(agentMailStatusLine({ account: active, inboxes: [] }), { text: "Connected, no inboxes yet", tone: "allow" });
  assert.deepEqual(
    agentMailStatusLine({ account: active, inboxes: [{ vmId: "a", status: "active" }, { vmId: "a", status: "active" }, { vmId: null, status: "unassigned" }] }),
    { text: "2 inboxes on 1 agent", tone: "allow" },
  );
  assert.equal(agentMailStatusLine({ account: active, inboxes: [{ vmId: "a", status: "needs_key" }] }).tone, "block");
});
