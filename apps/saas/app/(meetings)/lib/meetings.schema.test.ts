import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_MEETING_POLICY } from "@controlclaw/meetings";
import { meetingsPolicyInput } from "./meetings.schema";

// The console's procedure and the meetings_save tool on every MCP surface take this schema, so a
// value the agent and the firewall would refuse later is refused here, when it is saved.
test("meetings settings with a one-element list for a single value are refused at save", () => {
  const base = { ...DEFAULT_MEETING_POLICY, enabled: true };
  const speech = { provider: "openai" as const, credentialId: "key-1", model: "gpt-realtime-1.5", maxMinutes: 30 };
  const autoJoin = { enabled: true, mode: "transcript" as const, email: true, calendar: "off" as const, maxPerDay: 5 };
  assert.equal(meetingsPolicyInput.safeParse({ ...base, speech, autoJoin }).success, true);
  for (const policy of [
    { ...base, defaultMode: ["bidi"], speech },
    { ...base, defaultMode: ["transcript"] },
    { ...base, speech, autoJoin: { ...autoJoin, mode: ["bidi"] } },
    { ...base, autoJoin: { ...autoJoin, calendar: ["all"] } },
    { ...base, speech: { ...speech, provider: ["openai"] } },
    { ...base, invokers: ["owner-browser"] },
  ])
    assert.equal(meetingsPolicyInput.safeParse(policy).success, false, JSON.stringify(policy));
});
