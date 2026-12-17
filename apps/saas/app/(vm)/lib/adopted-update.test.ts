/**
 * Unit tests for updating machines the organization runs (byoc.md, Update): which release is offered,
 * what the machine's answer says, and what an agent's `/status` reports. REPORT-adopt-live B3, B6, B7.
 * Run: node scripts/run-tests.mjs unit "app/(vm)/lib/adopted-update"
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { adoptedAgentView, adoptedAvailable, adoptedOutcomeWithChange, adoptedUpdateOutcome, agentStatusPatch, agentUpdateFix, ALREADY_CURRENT_MARK, ALREADY_CURRENT_TOOL_MESSAGE, plainText, unpairedLine, updateBlockOf, alreadyCurrentLine, compareReleases, firewallRelease, firewallReportsRelease, newAgentLabel, outcomeOf, releaseVersionOf, UPDATE_REASON_MAX, updateOutcomeOf, updateReason } from "./adopted";

test("a release is major.minor.patch, with or without the v", () => {
  assert.equal(releaseVersionOf("v0.15.0"), "0.15.0");
  assert.equal(releaseVersionOf(" 0.15.1 "), "0.15.1");
  assert.equal(releaseVersionOf("0.15"), null);
  assert.equal(releaseVersionOf("0.15.0-rc1"), null);
});

test("releases compare by number, not as text", () => {
  assert.ok(compareReleases("0.15.0", "0.14.0")! > 0);
  assert.ok(compareReleases("0.9.0", "0.10.0")! < 0);
  assert.equal(compareReleases("v1.2.3", "1.2.3"), 0);
  assert.equal(compareReleases("1.2", "1.2.3"), null);
});

test("an older release is never offered, nor the installed one (B3)", () => {
  // The live run: the console named 0.14.0 while the machine ran 0.15.0.
  assert.equal(adoptedAvailable("0.14.0", "0.15.0").state, "current");
  assert.equal(adoptedAvailable("0.15.0", "0.15.0").state, "current");
  const newer = adoptedAvailable("0.15.1", "0.15.0");
  assert.equal(newer.state, "available");
  assert.equal(newer.toVersion, "0.15.1");
  assert.equal(newer.fromVersion, "0.15.0");
});

test("a machine that has not named its release is unknown, with why; no newest is unknown", () => {
  const silent = adoptedAvailable("0.15.0", null);
  assert.equal(silent.state, "unknown");
  assert.equal(silent.toVersion, "0.15.0");
  assert.match(silent.reason!, /has not said which release/);
  const unknown = adoptedAvailable(null, "0.15.0");
  assert.equal(unknown.state, "unknown");
  assert.ok(unknown.reason);
});

test("the refusal names the release it runs", () => {
  assert.equal(alreadyCurrentLine("firewall", "0.15.0"), "Your firewall is on 0.15.0, the newest release. There is nothing to update.");
});

test("Already on is not an install (B6)", () => {
  const o = adoptedUpdateOutcome({ version: "0.15.0", ok: true, message: "Already on 0.15.0.", at: "2026-12-03T14:58:00.000Z" });
  assert.equal(o?.tone, "info");
  assert.match(o!.text, /^Already on 0\.15\.0: .*nothing was installed/);
  assert.equal(adoptedUpdateOutcome({ version: "0.15.1", ok: true, message: "Updated to 0.15.1.", at: "x" })?.text, "Updated to 0.15.1.");
});

test("a failed update says why, in the machine's words, once (B6)", () => {
  const said = "The update to 0.14.0 failed. Its log on the machine says why: journalctl -u controlclaw-update-firewall-host.";
  const o = adoptedUpdateOutcome({ version: "0.14.0", ok: false, message: said, at: "x" });
  assert.equal(o?.tone, "bad");
  // The machine's words are always marked as its own, and its opening is not said twice.
  // A 0.15.0 unit names only its log (F11): said as such, not as "The machine said".
  assert.equal(o?.text, "The update to 0.14.0 failed. The machine did not say why; its log does: journalctl -u controlclaw-update-firewall-host.");
  const other = adoptedUpdateOutcome({ version: "0.14.0", ok: false, message: "0.14.0 is older than the 0.15.0 installed: an update never goes back.", at: "x" });
  assert.equal(other?.text, "The update to 0.14.0 failed. The machine said: 0.14.0 is older than the 0.15.0 installed: an update never goes back.");
  assert.equal(adoptedUpdateOutcome({ version: null, ok: false, message: null, at: "x" })?.text, "The update failed.");
  assert.equal(adoptedUpdateOutcome(null), null);
});

test("an agent's /status gives its OpenClaw and, after an update, its release (B7)", () => {
  const now = new Date("2026-12-03T15:00:00.000Z");
  const first = agentStatusPatch({ level: "limited" }, { install: { version: "2026.12.1" }, update: null }, now);
  assert.deepEqual(first, { openclaw: "2026.12.1" });
  const after = agentStatusPatch({ level: "limited", openclaw: "2026.12.1" }, { install: { version: "2026.12.1" }, update: { version: "0.15.0", ok: true, message: "Already on 0.15.0." } }, now);
  assert.deepEqual(after, { lastUpdate: { version: "0.15.0", ok: true, message: "Already on 0.15.0.", at: now.toISOString() }, version: "0.15.0" });
  // The same answer again changes nothing: no write on every status read.
  assert.equal(agentStatusPatch({ level: "limited", openclaw: "2026.12.1", version: "0.15.0", lastUpdate: after!.lastUpdate }, { install: { version: "2026.12.1" }, update: { version: "0.15.0", ok: true, message: "Already on 0.15.0." } }, now), null);
  // A failed update does not move the release.
  const failed = agentStatusPatch({ level: "limited", version: "0.15.0" }, { update: { version: "0.16.0", ok: false, message: "bad signature" } }, now);
  assert.equal(failed?.version, undefined);
  assert.equal(failed?.lastUpdate?.ok, false);
});

test("the Agents page button names the flow the organization has (D4)", () => {
  assert.equal(newAgentLabel(true), "Add an agent you run");
  assert.equal(newAgentLabel(false), "New agent");
});

test("the host's outcome when it sends one (PR 888), else from ok and Already on (0.15.0)", () => {
  assert.equal(outcomeOf({ ok: true, message: "The firewall runs 0.15.1.", outcome: "current" }), "current");
  assert.equal(outcomeOf({ ok: true, message: "Already on 0.15.1.", outcome: "installed" }), "installed");
  assert.equal(outcomeOf({ ok: true, message: "Already on 0.15.0." }), "current");
  assert.equal(outcomeOf({ ok: true, message: "The firewall runs 0.15.0." }), "installed");
  // Not ok is a failure whatever the outcome says.
  assert.equal(outcomeOf({ ok: false, message: "x", outcome: "current" }), "failed");
  assert.equal(updateOutcomeOf("current"), "current");
  assert.equal(updateOutcomeOf("weird"), null);
  assert.equal(updateOutcomeOf(undefined), null);
  const o = adoptedUpdateOutcome({ version: "0.15.1", ok: true, message: "The firewall runs 0.15.1.", outcome: "current", at: "x" });
  assert.equal(o?.tone, "info");
});

test("a machine's reason is one line, without control characters, capped", () => {
  assert.equal(updateReason("bad\nsignature\u0007 here\u2028x"), "bad signature here x");
  // Bidi overrides and zero-width characters are removed.
  assert.equal(updateReason("ab\u202ecd\u200bef\u2066gh\ufeff\u061c"), "abcdefgh");
  // Joiners stay: emoji and Persian need them.
  assert.equal(updateReason("👩\u200d💻 \u0645\u200c\u06cc"), "👩\u200d💻 \u0645\u200c\u06cc");
  assert.equal(updateReason("   "), null);
  assert.equal(updateReason(42), null);
  const long = updateReason("y".repeat(2000))!;
  assert.equal(long.length, UPDATE_REASON_MAX);
  assert.ok(long.endsWith("…"));
});

test("a firewall's release: the beat's, never the crate's 0.1.0 a 0.15.0 firewall sends (PR 888)", () => {
  assert.equal(firewallRelease({ version: "0.15.1" }), "0.15.1");
  assert.equal(firewallRelease({ version: "0.1.0" }), null);
  assert.equal(firewallRelease({ version: "0.1.0", lastUpdate: { version: "0.15.0", ok: true, message: "Already on 0.15.0.", at: "x" } }), "0.15.0");
  assert.equal(firewallRelease({ version: "0.1.0", lastUpdate: { version: "0.14.0", ok: false, message: "older", at: "x" } }), null);
  assert.equal(firewallRelease(null), null);
  // A later failure keeps the release a successful answer named (REVIEW-890 #6).
  assert.equal(firewallRelease({ version: "0.1.0", answeredRelease: "0.15.0", lastUpdate: { version: "0.15.1", ok: false, message: "bad signature", at: "x" } }), "0.15.0");
});

test("the machine's repeat of our head is cut only on a word boundary, and never empties its text", () => {
  const out = (message: string) => adoptedUpdateOutcome({ version: "0.14.0", ok: false, message, at: "x" })?.text;
  assert.equal(out("The update to 0.14.0 failedover to backup"), "The update to 0.14.0 failed. The machine said: The update to 0.14.0 failedover to backup");
  assert.equal(out("The update to 0.14.0 failed"), "The update to 0.14.0 failed. The machine said: The update to 0.14.0 failed");
  assert.equal(out("the update to 0.14.0 failed: bad key"), "The update to 0.14.0 failed. The machine said: bad key");
});

test("a release known only from an earlier answer is shown but never takes Update away (REVIEW-890 #6)", () => {
  assert.equal(firewallReportsRelease({ version: "0.1.0" }), false);
  assert.equal(firewallReportsRelease({ version: "0.15.1" }), true);
  const answered = adoptedAvailable("0.15.0", "0.15.0", { reported: false });
  assert.equal(answered.state, "unknown");
  assert.equal(answered.fromVersion, "0.15.0");
  assert.match(answered.reason!, /does not report it itself/);
  assert.equal(adoptedAvailable("0.15.1", "0.15.0", { reported: false }).state, "available");
});

test("an agent paired without --console, or with no update unit, is told so with the one command that fixes it (F1)", () => {
  // Its status: no console in its config.
  assert.equal(agentStatusPatch({ level: "limited" }, { adopted: false }, new Date())?.updateBlocked, "not-reporting");
  // From 0.15.2 the vm-agent says whether the unit is there.
  assert.equal(agentStatusPatch({ level: "limited" }, { adopted: true, updater: false }, new Date())?.updateBlocked, "no-unit");
  // Fixed: it reports now (0.15.1 says no more), or says the unit is there.
  assert.equal(agentStatusPatch({ level: "limited", updateBlocked: "not-reporting" }, { adopted: true }, new Date())?.updateBlocked, null);
  assert.equal(agentStatusPatch({ level: "limited", updateBlocked: "no-unit" }, { adopted: true, updater: true }, new Date())?.updateBlocked, null);
  // The unit's own refusal, and an update that went through.
  const refused = { update: { version: "0.15.1", ok: false, message: "The update to 0.15.1 failed: The installed vm-agent's release is not known (…)" } };
  assert.equal(agentStatusPatch({ level: "limited" }, refused, new Date())?.updateBlocked, "not-recorded");
  assert.equal(agentStatusPatch({ level: "limited", updateBlocked: "not-recorded" }, { adopted: true, updater: true }, new Date()), null, "the unit is there, the release still unknown");
  assert.equal(agentStatusPatch({ level: "limited", updateBlocked: "not-recorded" }, { update: { version: "0.15.1", ok: true, message: "done" } }, new Date())?.updateBlocked, null);
  // Recorded since (connect --console of 0.15.2), on the newest release: no update can go through to
  // clear it, so the vm-agent's word does (review N3).
  assert.equal(agentStatusPatch({ level: "limited", updateBlocked: "not-recorded" }, { adopted: true, updater: true, release_recorded: true }, new Date())?.updateBlocked, null);
  assert.equal(agentStatusPatch({ level: "limited", updateBlocked: "not-recorded" }, { adopted: true, updater: true, release_recorded: false }, new Date()), null, "still not recorded: the line stays");
  assert.equal(agentStatusPatch({ level: "limited", updateBlocked: "no-unit" }, { adopted: true, updater: false, release_recorded: true }, new Date()), null, "recorded, but no unit: that line stays");
  // Nothing new: nothing written.
  assert.equal(agentStatusPatch({ level: "limited" }, {}, new Date()), null);
  assert.equal(updateBlockOf("agent 409: This machine has no update unit: run …"), "no-unit");
  assert.equal(updateBlockOf("The code expired"), null);
  const fix = agentUpdateFix("not-reporting", "https://console.example");
  assert.equal(fix?.command, "sudo controlclaw connect --console https://console.example");
  assert.match(fix?.line ?? "", /connected without --console/);
  assert.match(fix?.note ?? "", /0\.15\.2 or newer[\s\S]*Nothing is paired again/);
  assert.equal(agentUpdateFix(null, "https://console.example"), null);
  // On the agent's page: not while it waits for its code, nor once its firewall no longer lists it.
  const row = { provider: "adopted", status: "running", adoption: { level: "limited" as const, updateBlocked: "no-unit" as const } };
  assert.equal(adoptedAgentView(row, null, "https://console.example")?.updates?.command, "sudo controlclaw connect --console https://console.example");
  assert.equal(adoptedAgentView({ ...row, status: "creating" }, null, "https://console.example")?.updates, null);
  assert.equal(adoptedAgentView({ ...row, adoption: { ...row.adoption, unpairedAt: "2026-12-03T19:00:00.000Z" } }, null, "https://console.example")?.updates, null);
});

test("a refusal that never reached the update unit is shown, with who refused it (F2)", () => {
  const at = new Date("2026-12-03T18:50:00.000Z");
  const change = { status: "failed", error: "agent 409: This machine has no update unit: run …", summary: "Update to 0.15.1: ControlClaw's agent on openclaw", createdAt: at };
  assert.deepEqual(adoptedOutcomeWithChange(undefined, change), { tone: "bad", text: "The update to 0.15.1 failed. The agent said: This machine has no update unit: run …", at: at.toISOString() });
  // A refusal by the console or the firewall: said as such, not as the machine's words.
  assert.equal(adoptedOutcomeWithChange(undefined, { ...change, error: "Too many wrong codes. Start the update again." })?.text, "The update to 0.15.1 failed: Too many wrong codes. Start the update again.");
  // The machine's later answer wins; an older one does not.
  const later = { version: "0.15.1", ok: true, message: "done", at: "2026-12-03T19:00:00.000Z" };
  assert.equal(adoptedOutcomeWithChange(later, change)?.text, "Updated to 0.15.1.");
  assert.equal(adoptedOutcomeWithChange({ ...later, at: "2026-12-03T18:00:00.000Z" }, change)?.tone, "bad");
  // Not failed, or failed with no reason: the machine's answer as before.
  assert.equal(adoptedOutcomeWithChange(later, { ...change, status: "expired" })?.text, "Updated to 0.15.1.");
  assert.equal(adoptedOutcomeWithChange(null, { ...change, error: null }), null);
});

test("the agents dialog's line and the unpaired lines (F3)", () => {
  assert.match(unpairedLine("agent_d8c1", "address"), /paired again, as a new agent \(agent_d8c1\)[\s\S]*Remove this one/);
  assert.match(unpairedLine(null, null), /no longer has this agent paired/);
  // A row marked before the console kept how it was found: worded as a guess.
  assert.match(unpairedLine("agent_d8c1", undefined), /if that is this machine paired again/);
  // Found as the only agent paired since, not at its address: worded as a guess (review N4).
  assert.match(unpairedLine("agent_d8c1", "only-new"), /One agent was paired since \(agent_d8c1\): if that is this machine paired again, remove this one/);
  assert.doesNotMatch(unpairedLine("agent_d8c1", "only-new"), /Its machine paired again/);
  assert.match(unpairedLine("agent_d8c1", "address"), /Its machine paired again, as a new agent/);
  assert.equal(ALREADY_CURRENT_TOOL_MESSAGE, "It is on the newest release already: there is nothing to update.");
});

test("the MCP refusal on a machine that is current says so, in a fixed sentence (F10)", async () => {
  const { ORPCError } = await import("@orpc/server");
  const { toolError } = await import("@/lib/tools/errors");
  const error = new ORPCError("PRECONDITION_FAILED", { message: alreadyCurrentLine("firewall", "0.15.1"), data: { confirm: ALREADY_CURRENT_MARK } });
  assert.deepEqual(toolError(error), { code: "PRECONDITION_FAILED", reason: "already_current", message: ALREADY_CURRENT_TOOL_MESSAGE });
});

test("the id of a new pairing and a machine's name are shown as plain text (review finding 10)", () => {
  const sneaky = "agent_‮dcba​\u0000x";
  assert.equal(plainText(sneaky, 64), "agent_dcba x");
  assert.match(unpairedLine(sneaky, "address"), /new agent \(agent_dcba x\)/);
  const view = adoptedAgentView({ provider: "adopted", status: "running", adoption: { level: "limited", unpairedAt: "2026-12-03T19:00:00.000Z", replacedBy: sneaky } }, null, "https://console.example");
  assert.equal(view?.unpaired?.replacedBy, "agent_dcba x");
  assert.equal(plainText("ul-dock⁦", 253), "ul-dock");
  assert.equal(plainText("x".repeat(300), 253)?.length, 253);
});
