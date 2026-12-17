import assert from "node:assert/strict";
import {
  maskPhoneMetadata,
  maskTwilioAccountSids,
} from "@/lib/firewall/phone-activity";
import { phoneInput, phoneSummary, emptyPhone, phoneStatusLine, phoneCommand } from "./phone.schema";
const sid = `AC${"a".repeat(28)}1234`;
assert.equal(
  maskTwilioAccountSids(`Connect ${sid}; ${sid.toUpperCase()}`),
  "Connect AC…1234; AC…1234",
);
assert.equal(maskTwilioAccountSids("AC…1234"), "AC…1234");
assert.deepEqual(
  maskPhoneMetadata({ message: sid, data: [sid, null, { accountSid: sid }] }),
  { message: "AC…1234", data: ["AC…1234", null, { accountSid: "AC…1234" }] },
);
for (const input of [sid, "AC…1234"])
  assert.equal(
    phoneSummary.parse({ ...emptyPhone, accountSid: input }).accountSid,
    "AC…1234",
  );
assert.equal(phoneSummary.parse(emptyPhone).accountSid, null);
assert.equal(
  phoneInput.parse({
    action: "connect",
    accountSid: sid,
    authToken: "a".repeat(32),
  }).action,
  "connect",
);
assert.equal(
  phoneInput.safeParse({
    action: "connect",
    accountSid: "AC…1234",
    authToken: "a".repeat(32),
  }).success,
  false,
);
console.log("Phone SID masking and legacy summary compatibility passed");

{
  const agents = [{ id: "vm", name: "Support" }];
  const assignment = {
    vmId: "vm",
    numberSid: `PN${"b".repeat(32)}`,
    number: "+14155550123",
    status: "active" as const,
    allowFrom: [],
    allowAll: false,
  };
  const line = (summary: Partial<typeof emptyPhone>, needsToken = false) =>
    phoneStatusLine({ summary: { ...emptyPhone, ...summary }, needsToken, agents });
  assert.deepEqual(line({}), { text: "Not set up", tone: "muted" });
  assert.equal(line({ accountSid: "AC…1234" }, true).tone, "block");
  assert.deepEqual(line({ accountSid: "AC…1234" }), { text: "Connected, no number assigned", tone: "allow" });
  assert.deepEqual(line({ accountSid: "AC…1234", assignment }), { text: "+14155550123 on Support", tone: "allow" });
  assert.equal(line({ accountSid: "AC…1234", assignment: { ...assignment, status: "pending" } }).tone, "ask");
  assert.equal(line({ accountSid: "AC…1234", assignment: { ...assignment, status: "setup_failed" } }).tone, "block");
}

// Every change goes to the firewall as a proposal, wake words included; removals are their own commands.
for (const action of ["connect", "assign", "callers", "limits", "wake", "voice"] as const) assert.equal(phoneCommand(action), "phone.propose", action);
for (const action of ["read", "push", "unassign", "disconnect"] as const) assert.equal(phoneCommand(action), `phone.${action}`);
assert.equal(phoneInput.safeParse({ action: "wake", wake: { enabled: true, words: ["Jarvis"] } }).success, true);
assert.equal(phoneInput.safeParse({ action: "wake", wake: { enabled: true, words: ["ok"] } }).success, false);
