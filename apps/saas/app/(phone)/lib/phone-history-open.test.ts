/**
 * Opening the agent's call history (`next: "phone"`): the box must serve the page and the firewall
 * must sign tickets for it, or the console asks for the right update.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { openRefusal } from "@/app/(vm)/lib/open-link.server";
import { parseBoxSoftware } from "@/app/(vm)/lib/software.schema";

const now = new Date("2026-10-05T10:00:00Z");
const firewall = (over: Record<string, unknown> = {}) => ({
  access: { at: "", open: true, phone: true, origin: null, freeWindow: false, pending: null, devices: [], deviceCount: 0, ...over },
  lastSeenAt: new Date(now.getTime() - 5_000),
});
const box = (features: string[]) => ({ secured: true, software: { agent: null, release: null, openclaw: "2026.9.8", features } });

test("call history opens only on a box that serves it, through a firewall that signs for it", () => {
  assert.equal(openRefusal(box(["open_v1", "phone_page"]), firewall(), "phone", now), null);
  assert.match(openRefusal(box(["open_v1", "logs_page"]), firewall(), "phone", now)!.message, /Update this agent/);
  assert.match(openRefusal(box(["open_v1", "phone_page"]), firewall({ phone: false }), "phone", now)!.message, /Update your firewall/);
  assert.match(openRefusal(box(["open_v1", "phone_page"]), firewall({ phone: undefined }), "phone", now)!.message, /Update your firewall/);
  assert.match(openRefusal({ secured: false, software: null }, firewall(), "phone", now)!.message, /no firewall/);
});

test("the box's phone_page feature is kept from its software report", () => {
  const sw = parseBoxSoftware({ openclaw: "2026.9.8", features: ["open_v1", "phone_page", "made_up"] });
  assert.deepEqual(sw?.features, ["open_v1", "phone_page"]);
});

test("Doctor links open on the firewall's key report when the agent's own report lacks doctor_v1", () => {
  const fw = { access: { at: "", open: true, doctor: true, doctorChat: true, origin: null, freeWindow: false, pending: null, devices: [], deviceCount: 0 }, lastSeenAt: new Date(now.getTime() - 5_000) };
  const old = { id: "a1", ...box(["open_v1"]) };
  assert.match(openRefusal(old, fw, "doctor-chat", now)!.message, /Update this agent/);
  assert.equal(openRefusal(old, { ...fw, agentsReach: { at: "", agents: {}, doctorKeys: ["a1"] } }, "doctor-chat", now), null);
  assert.match(openRefusal(old, { ...fw, agentsReach: { at: "", agents: {}, doctorKeys: ["a2"] } }, "doctor", now)!.message, /Update this agent/);
});

test("Firewall Doctor links open on the firewall row only when it repairs itself and answers", () => {
  const access = { at: "", open: true, doctor: true, doctorChat: true, origin: null, freeWindow: false, pending: null, devices: [], deviceCount: 0 };
  const fwBox = { id: "fw", role: "mitm", secured: true, software: null };
  const fw = (over: Record<string, unknown> = {}, seen = 5_000) => ({ access: { ...access, ...over }, lastSeenAt: new Date(now.getTime() - seen) });
  assert.match(openRefusal(fwBox, fw(), "doctor-chat", now)!.message, /Update your firewall/);
  assert.equal(openRefusal(fwBox, fw({ doctorFirewall: true }), "doctor-chat", now), null);
  assert.equal(openRefusal(fwBox, fw({ doctorFirewall: true }), "doctor", now), null);
  assert.match(openRefusal(fwBox, fw({ doctorFirewall: true }, 10 * 60_000), "doctor-chat", now)!.message, /isn't answering/);
});
