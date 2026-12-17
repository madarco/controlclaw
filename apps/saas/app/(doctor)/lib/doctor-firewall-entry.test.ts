/**
 * `GET /dashboard/doctor/firewall?vm=<id>` (doctor-firewall-entry.ts): where the Doctor links on the
 * agent box and the firewall's Logs page send the browser. Run: npx tsx app/(doctor)/lib/doctor-firewall-entry.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { doctorFirewallEntry, doctorTabPath, type DoctorEntryDeps, type DoctorEntrySession } from "./doctor-firewall-entry";

const owner: DoctorEntrySession = { organizationId: "org", userId: "u1", memberRole: "owner", email: "o@example.com" };
const boxes: Record<string, { id: string; role: string }> = { agent_1: { id: "agent_1", role: "openclaw" }, fw_1: { id: "fw_1", role: "mitm" } };

function deps(over: Partial<DoctorEntryDeps> & { opened?: string[] } = {}): DoctorEntryDeps {
  const opened = over.opened ?? [];
  return {
    session: async () => owner,
    findTarget: async (org, id) => (org === "org" ? (boxes[id] ?? null) : null),
    firewallOf: async (org) => (org === "org" ? boxes.fw_1! : null),
    open: async (_s, vmId) => {
      opened.push(vmId);
      return { url: `https://fw.ccl.bot/__cc/doctor/start/open#i=intent-for-${vmId}` };
    },
    ...over,
  };
}

test("an owner goes straight to the firewall's Doctor page, with that agent selected", async () => {
  const opened: string[] = [];
  assert.equal(await doctorFirewallEntry("agent_1", deps({ opened })), "https://fw.ccl.bot/__cc/doctor/start/open#i=intent-for-agent_1");
  assert.deepEqual(opened, ["agent_1"]);
  assert.equal(await doctorFirewallEntry("fw_1", deps()), "https://fw.ccl.bot/__cc/doctor/start/open#i=intent-for-fw_1", "from the firewall's own pages");
  assert.equal(await doctorFirewallEntry(null, deps()), "https://fw.ccl.bot/__cc/doctor/start/open#i=intent-for-fw_1", "no agent named: the organization's firewall");
});

test("signed out: to the sign-in page, and back here after", async () => {
  assert.equal(await doctorFirewallEntry("agent_1", deps({ session: async () => null })), `/login?returnUrl=${encodeURIComponent("/dashboard/doctor/firewall?vm=agent_1")}`);
  assert.equal(await doctorFirewallEntry("../x", deps({ session: async () => null })), `/login?returnUrl=${encodeURIComponent("/dashboard/doctor/firewall")}`, "a malformed id is dropped");
});

test("a member, or a firewall that cannot open the page: the Doctor tab, pointed at its firewall entry", async () => {
  const opened: string[] = [];
  const member = deps({ session: async () => ({ ...owner, memberRole: "member" }), opened });
  assert.equal(await doctorFirewallEntry("agent_1", member), "/dashboard/agents/agent_1?open=doctor-firewall#doctor");
  assert.deepEqual(opened, [], "no intent is signed for a member");
  const down = deps({ open: async () => Promise.reject(new Error("Your firewall isn't answering")) });
  assert.equal(await doctorFirewallEntry("agent_1", down), "/dashboard/agents/agent_1?open=doctor-firewall#doctor");
  assert.equal(await doctorFirewallEntry("fw_1", down), "/dashboard/firewall?open=doctor-firewall#doctor");
});

test("an agent outside the open organization, or no firewall: the agent list, never another org's box", async () => {
  const opened: string[] = [];
  assert.equal(await doctorFirewallEntry("someone_elses", deps({ opened })), "/dashboard/agents");
  assert.equal(await doctorFirewallEntry(null, deps({ firewallOf: async () => null, opened })), "/dashboard/agents");
  assert.equal(await doctorFirewallEntry("agent_1", deps({ session: async () => ({ ...owner, organizationId: "other" }), opened })), "/dashboard/agents");
  assert.deepEqual(opened, []);
});

test("the tab path escapes the id", () => {
  assert.equal(doctorTabPath({ id: "a b", role: "openclaw" }), "/dashboard/agents/a%20b?open=doctor-firewall#doctor");
});
