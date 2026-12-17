import assert from "node:assert/strict";
import { test } from "node:test";
import { ORPCError } from "@orpc/server";
import { assertPairedOrConfirmed, askUnpaired, lockedAlreadyWarning, lostBadgeTitle, promptTitle, recoveryKeyPhrase, recoveryKeyState, unpairedRestoreWarning, unpairedSnapshotWarning, SAYS_LOCKED_TITLE, SILENT_TITLE, SILENT_WARNING, diskCardNote, diskLockedUnpaired, diskPairing, hasEncryptedDisk, pairingOf, recoverableDisk, unpairedPrompt, unpairedWarning, unrecoverablePrompt, UNPAIRED_CONFIRM, UNPAIRED_TOOL_MESSAGE, UNRECOVERABLE_CONFIRM, UNRECOVERABLE_TOOL_MESSAGE, UNRECOVERABLE_WAIT, UNRECOVERABLE_WAIT_MESSAGE, UNRECOVERABLE_WARNING, type PairingBox } from "./disk-pairing";
import { toolError } from "@/lib/tools/errors";
import { restartWaitingLine } from "@/app/(health)/lib/health-rules";
import { reportedPartners } from "./disk-encryption";
import { hardRebootBox, runHardRebootAgent, type HardRebootTarget } from "./hard-reboot.server";

const now = new Date("2026-10-13T01:13:00Z");
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
const at = { now };
const NEW: PairingBox = { role: "openclaw", status: "running", diskState: "unlocked", diskPartners: 0, diskSeenAt: ago(0.5), secured: true, createdAt: ago(7) };

test("what the console knows: paired; pairing or no longer paired while the box's word is fresh; unknown once it is old", () => {
  assert.equal(pairingOf(NEW, at), "pairing");
  assert.equal(pairingOf({ ...NEW, diskPartners: 1 }, at), "paired");
  // A box that does not say (older software), a locked one: nothing to ask.
  assert.equal(pairingOf({ ...NEW, diskPartners: null }, at), "paired");
  assert.equal(pairingOf({ ...NEW, diskState: "locked" }, at), "paired");
  assert.equal(pairingOf(null, at), "paired");
  // The last word was "no partner" and it is more than a few reports old: a hung agent, or one that paired and went quiet.
  assert.equal(pairingOf({ ...NEW, diskSeenAt: ago(5.1) }, at), "unknown");
  assert.equal(pairingOf({ ...NEW, diskSeenAt: null }, at), "unknown");
  assert.equal(pairingOf({ ...NEW, diskSeenAt: ago(4.9) }, at), "pairing");
  // Past its first hour, an agent with no partner has lost it: that is not a matter of minutes.
  assert.equal(pairingOf({ ...NEW, createdAt: ago(59) }, at), "pairing");
  assert.equal(pairingOf({ ...NEW, createdAt: ago(61) }, at), "lost");
  assert.equal(pairingOf({ ...NEW, createdAt: ago(60 * 24 * 90) }, at), "lost");
});

test("an agent that has said nothing about its disk: pairing for a quarter of an hour, then its disk may be locked", () => {
  const silent: PairingBox = { role: "openclaw", status: "running", diskState: "none", diskPartners: null, secured: true, createdAt: ago(7) };
  assert.equal(pairingOf(silent, at), "pairing");
  assert.equal(pairingOf({ ...silent, createdAt: ago(7).toISOString() }, at), "pairing");
  // Restarted before its first report: it never says anything, and is not called a plain disk after half an hour.
  assert.equal(pairingOf({ ...silent, createdAt: ago(16) }, at), "silent");
  assert.equal(pairingOf({ ...silent, createdAt: ago(60 * 24 * 3) }, at), "silent");
  // After a person confirmed an action on it a 0 is on record: still asked about.
  assert.equal(pairingOf({ ...silent, diskPartners: 0 }, at), "pairing");
  assert.equal(pairingOf({ ...silent, diskPartners: 0, createdAt: ago(40) }, at), "silent");
  // ENABLE_DISK_ENCRYPTION=false: a secured agent has no encrypted disk, so nothing is pairing or locked.
  assert.equal(pairingOf(silent, { now, encryption: false }), "paired");
  assert.equal(pairingOf({ ...silent, createdAt: ago(40) }, { now, encryption: false }), "paired");
  // A provision that failed, or is still going.
  for (const status of ["error", "initializing", "creating", "off"]) assert.equal(pairingOf({ ...silent, status }, at), "paired");
  // Not behind a firewall, or built before disks were encrypted (26 September 2026).
  assert.equal(pairingOf({ ...silent, secured: false }, at), "paired");
  assert.equal(pairingOf({ ...silent, createdAt: new Date("2026-09-20T00:00:00Z") }, at), "paired");
  assert.equal(pairingOf({ ...silent, createdAt: null }, at), "paired");
});

test("an agent in Docker has no encrypted disk: never pairing or maybe locked, and nothing is asked before a restart", () => {
  const silent: PairingBox = { role: "openclaw", status: "running", diskState: "none", diskPartners: null, secured: true, createdAt: ago(16) };
  const docker: PairingBox = { ...silent, provider: "docker" };
  assert.equal(hasEncryptedDisk(docker), false);
  assert.equal(hasEncryptedDisk({ provider: "hetzner" }), true);
  assert.equal(hasEncryptedDisk({}), true);
  // Past the quarter of an hour: the Hetzner agent may be locked, the Docker one has nothing to say.
  assert.equal(pairingOf({ ...silent, provider: "hetzner" }, at), "silent");
  assert.equal(diskCardNote({ ...silent, provider: "hetzner" }, at), "silent");
  assert.equal(pairingOf(docker, at), "paired");
  assert.equal(diskCardNote(docker, at), null);
  // Its first minutes, and after a person confirmed an action on it (a 0 on record).
  assert.equal(pairingOf({ ...docker, createdAt: ago(7) }, at), "paired");
  assert.equal(diskPairing({ ...docker, createdAt: ago(7) }, at), false);
  assert.equal(pairingOf({ ...docker, diskPartners: 0, createdAt: ago(40) }, at), "paired");
  // A restart or a stop goes on without a question, whatever the console knows of its recovery key.
  assert.doesNotThrow(() => assertPairedOrConfirmed({ ...docker, recoverable: false }, undefined, at));
  assert.throws(() => assertPairedOrConfirmed({ ...silent, provider: "hetzner", recoverable: false }, undefined, at), ORPCError);
});

test("the card: Pairing for a new agent, not paired for an older one, maybe locked for a silent one, and only while running", () => {
  assert.equal(diskPairing(NEW, at), true);
  assert.equal(diskCardNote(NEW, at), "pairing");
  assert.equal(diskCardNote({ ...NEW, createdAt: ago(90) }, at), "lost");
  assert.equal(diskCardNote({ ...NEW, diskState: "none", diskPartners: null, createdAt: ago(20) }, at), "silent");
  assert.equal(diskCardNote({ ...NEW, status: "error" }, at), null);
  assert.equal(diskCardNote({ ...NEW, diskSeenAt: ago(30) }, at), null);
  assert.equal(diskCardNote({ ...NEW, diskPartners: 1 }, at), null);
  assert.equal(diskCardNote({ ...NEW, role: "mitm" }, at), null);
  assert.equal(diskCardNote({ ...NEW, diskState: "none", diskPartners: null }, { now, encryption: false }), null);
});

test("locked and never paired: only then is the owner told no other box will open it", () => {
  assert.equal(diskLockedUnpaired({ diskState: "locked", diskPartners: 0 }), true);
  assert.equal(diskLockedUnpaired({ diskState: "locked", diskPartners: 1 }), false);
  assert.equal(diskLockedUnpaired({ diskState: "locked", diskPartners: null }), false);
  assert.equal(diskLockedUnpaired({ diskState: "unlocked", diskPartners: 0 }), false);
});

test("the count a box reports: a whole number, and only from a box whose disk is open", () => {
  assert.equal(reportedPartners({ locked: false, partners: 0 }), 0);
  assert.equal(reportedPartners({ locked: false, partners: 2 }), 2);
  assert.equal(reportedPartners({ locked: true, partners: 0 }), null);
  for (const bad of [undefined, null, "1", 1.5, -1, 65, [], {}, true]) assert.equal(reportedPartners({ locked: false, partners: bad }), null);
});

const warned = (fn: () => void): { message: string; data: unknown } | null => {
  try {
    fn();
    return null;
  } catch (err) {
    assert.ok(err instanceof ORPCError && err.code === "PRECONDITION_FAILED", String(err));
    return { message: err.message, data: err.data };
  }
};

test("an action that restarts the server asks first, and goes on when the person confirms", () => {
  const first = warned(() => assertPairedOrConfirmed(NEW, undefined, at));
  assert.deepEqual(first?.data, { confirm: UNPAIRED_CONFIRM, pairing: "pairing" });
  assert.equal(first?.message, unpairedWarning("pairing"));
  assert.match(first!.message, /not paired with your firewall yet\. If you go on, it comes back locked and only the recovery key you had when this agent was created opens it/);
  // What a dialog reads off the refusal, and nothing off any other error.
  assert.equal(unpairedPrompt(first), first!.message);
  assert.equal(unpairedPrompt(new Error("no")), null);
  assert.equal(unpairedPrompt({ message: "x", data: { confirm: "other" } }), null);
  // Confirmed: never a hard refusal, whatever the box says about itself.
  assert.equal(warned(() => assertPairedOrConfirmed(NEW, true, at)), null);
  assert.equal(warned(() => assertPairedOrConfirmed({ ...NEW, diskSeenAt: ago(60) }, true, at)), null);
  // An older agent with a fresh 0: its disk is no longer paired. Not "a new agent pairs within minutes"; the Firewall page.
  const lost = warned(() => assertPairedOrConfirmed({ ...NEW, createdAt: ago(60 * 24 * 90) }, false, at));
  assert.deepEqual(lost?.data, { confirm: UNPAIRED_CONFIRM, pairing: "lost" });
  assert.match(lost!.message, /no longer paired with your firewall.*comes back locked.*Firewall page/);
  assert.doesNotMatch(lost!.message, /new agent|not paired with your firewall yet/);
  // One that never said anything about its disk.
  const never = warned(() => assertPairedOrConfirmed({ ...NEW, diskState: "none", diskPartners: null, createdAt: ago(20) }, false, at));
  assert.deepEqual(never?.data, { confirm: UNPAIRED_CONFIRM, pairing: "silent" });
  assert.match(never!.message, /said nothing about its disk.*recovery key/);
  // Not known (the agent went quiet): the warning says so, and does not call an old agent new.
  const quiet = warned(() => assertPairedOrConfirmed({ ...NEW, diskSeenAt: ago(60), createdAt: ago(60 * 24 * 90) }, false, at));
  assert.deepEqual(quiet?.data, { confirm: UNPAIRED_CONFIRM, pairing: "unknown" });
  assert.match(quiet!.message, /last said that its disk is not paired.*has not reported since/);
  assert.doesNotMatch(quiet!.message, /new agent/);
  // Paired, a firewall, a brain: nothing is asked.
  assert.equal(warned(() => assertPairedOrConfirmed({ ...NEW, diskPartners: 1 }, false, at)), null);
  assert.equal(warned(() => assertPairedOrConfirmed({ ...NEW, role: "mitm" }, false, at)), null);
  assert.equal(warned(() => assertPairedOrConfirmed({ ...NEW, role: "gbrain" }, false, at)), null);
  assert.deepEqual(warned(() => askUnpaired("told", false))?.data, { confirm: UNPAIRED_CONFIRM });
  assert.equal(warned(() => askUnpaired("told", true)), null);
});

const BOX: HardRebootTarget = { id: "vm-1", name: "new-agent", status: "running", hetznerServerId: 4242, role: "openclaw", diskState: "unlocked", diskPartners: 0, diskSeenAt: new Date(), secured: true, createdAt: new Date(Date.now() - 7 * 60_000) };

test("hard reboot: asked first while unpaired, done when confirmed, and a hung agent can always be rebooted", async () => {
  const rebooted: number[] = [];
  const reboot = async (id: number) => void rebooted.push(id);
  await assert.rejects(hardRebootBox(BOX, { reboot }), (e: unknown) => unpairedPrompt(e) !== null);
  assert.deepEqual(rebooted, []);
  await hardRebootBox(BOX, { reboot, confirmUnpaired: true });
  assert.deepEqual(rebooted, [4242]);
  // Hung at minute 3 with a stored 0, hours ago: asked, with the "not known" words, and done on confirm.
  const hung = { ...BOX, diskSeenAt: new Date(Date.now() - 3 * 3600_000) };
  await assert.rejects(hardRebootBox(hung, { reboot }), (e: unknown) => /has not reported since/.test(unpairedPrompt(e) ?? ""));
  await hardRebootBox(hung, { reboot, confirmUnpaired: true });
  // Paired, a box that does not say, a plain disk, one with no disk columns at all: straight through.
  for (const box of [{ ...BOX, diskPartners: 1 }, { ...BOX, diskPartners: null }, { ...BOX, diskState: "none" as const, secured: false }, { id: "vm-2", name: "old", status: "running", hetznerServerId: 7 }]) await hardRebootBox(box, { reboot });
  assert.equal(rebooted.length, 6);
});

test("the agent's Hard reboot carries the confirmation through, and records nothing when it only asked", async () => {
  const events: unknown[] = [];
  const rebooted: number[] = [];
  const deps = { load: async () => BOX, reboot: async (id: number) => void rebooted.push(id), emit: async (e: unknown) => void events.push(e) };
  await assert.rejects(runHardRebootAgent("org-1", { userId: "u", memberRole: "owner" }, "vm-1", deps), (e: unknown) => unpairedPrompt(e) !== null);
  assert.deepEqual([events, rebooted], [[], []]);
  await runHardRebootAgent("org-1", { userId: "u", memberRole: "owner" }, "vm-1", { ...deps, confirmUnpaired: true });
  assert.deepEqual([events.length, rebooted], [1, [4242]]);
  // A member cannot confirm their way past the role check.
  await assert.rejects(runHardRebootAgent("org-1", { userId: "u", memberRole: "member" }, "vm-1", { ...deps, confirmUnpaired: true }), /Only owners and admins/);
});

test("a tool is told one fixed sentence about an unpaired disk, and never the server's own words or a way to go on", () => {
  const refusal = warned(() => assertPairedOrConfirmed(NEW, undefined, at));
  const error = Object.assign(new ORPCError("PRECONDITION_FAILED", { message: refusal!.message, data: refusal!.data }));
  assert.deepEqual(toolError(error), { code: "PRECONDITION_FAILED", reason: "disk_unpaired", message: UNPAIRED_TOOL_MESSAGE });
  assert.match(UNPAIRED_TOOL_MESSAGE, /not paired with the firewall.*was not done.*only on the agent's page in the console/);
  // The same sentence for every kind of unpaired, so nothing of the server's message is passed on.
  for (const box of [{ ...NEW, createdAt: ago(600) }, { ...NEW, diskSeenAt: ago(60) }, { ...NEW, diskState: "none" as const, diskPartners: null, createdAt: ago(20) }]) {
    const r = warned(() => assertPairedOrConfirmed(box, undefined, at));
    assert.equal(toolError(new ORPCError("PRECONDITION_FAILED", { message: r!.message, data: r!.data })).message, UNPAIRED_TOOL_MESSAGE);
  }
  // Any other refusal, and any other marker, is the generic answer as before.
  assert.deepEqual(toolError(new ORPCError("PRECONDITION_FAILED", { message: "secret detail" })), { code: "PRECONDITION_FAILED", message: "Could not complete this action. Check the console and try again." });
  assert.equal(toolError(new ORPCError("PRECONDITION_FAILED", { message: "x", data: { confirm: "something-else" } })).reason, undefined);
  assert.equal(toolError(new ORPCError("PRECONDITION_FAILED", { message: "x", data: { confirm: "constructor" } })).reason, undefined);
  assert.deepEqual(toolError(error, true), { code: "ABORTED", message: "Could not complete this action. Check the console and try again." });
});

test("no tool takes the confirmation: a person gives it in the console, never a connected app", async () => {
  const { tools: agentTools } = await import("@/app/(agents)/lib/agents.tools");
  for (const tool of agentTools as Array<{ name: string; input: { safeParse: (v: unknown) => { success: boolean; data?: Record<string, unknown> } } }>) {
    const parsed = tool.input.safeParse({ id: "vm-1", vmId: "vm-1", size: "large", confirmUnpaired: true });
    if (parsed.success) assert.equal("confirmUnpaired" in (parsed.data ?? {}), false, `${tool.name} takes confirmUnpaired`);
  }
  // The two that power a server off say both reasons they can be refused with.
  for (const name of ["agents_pause", "agents_resize"]) {
    const tool = (agentTools as Array<{ name: string; description: string }>).find((t) => t.name === name);
    assert.match(tool?.description ?? "", /reason disk_unpaired.*reason disk_unrecoverable.*only on the agent's page/, name);
  }
});

test("health: a restart that waits for an unpaired disk is said, and nothing is said otherwise", () => {
  const line = restartWaitingLine({ rebootRequired: true, unpaired: true });
  assert.deepEqual([line?.id, line?.tone, line?.title], ["restart-waiting", "warn", "Restart waiting: this disk isn’t paired"]);
  assert.equal(restartWaitingLine({ rebootRequired: true, unpaired: false }), null);
  assert.equal(restartWaitingLine({ rebootRequired: false, unpaired: true }), null);
});

test("recoverable: the console holds the sealed passphrase AND a report of the box was accepted", () => {
  assert.equal(recoverableDisk({ diskRecoveryBlob: { v: 1 }, diskUnlockIdentity: "pem" }), true);
  // Case (a): no report accepted yet. Its locked report would be refused, so its page never offers the key.
  assert.equal(recoverableDisk({ diskRecoveryBlob: null, diskUnlockIdentity: null }), false);
  assert.equal(recoverableDisk({ diskRecoveryBlob: { v: 1 }, diskUnlockIdentity: null }), false);
  // Case (b): reported, and nothing sealed. Nothing opens that disk.
  assert.equal(recoverableDisk({ diskRecoveryBlob: null, diskUnlockIdentity: "pem" }), false);
  assert.equal(recoverableDisk({}), false);
});

test("nothing could open the disk afterwards: refused in the agent's first quarter of an hour, whatever is confirmed", () => {
  // (a) a new agent with no report accepted; (b) one that reported 0 partners and has no sealed passphrase.
  const a: PairingBox = { role: "openclaw", name: "nora", status: "running", diskState: "none", diskPartners: null, secured: true, createdAt: ago(7), recoverable: false };
  const b: PairingBox = { ...NEW, name: "nora", recoverable: false };
  for (const box of [a, b]) {
    for (const [confirmed, confirmName] of [[undefined, undefined], [true, undefined], [true, "nora"]] as const) {
      const refused = warned(() => assertPairedOrConfirmed(box, confirmed, { now, confirmName }));
      assert.deepEqual(refused?.data, { confirm: UNRECOVERABLE_WAIT, pairing: "pairing" });
      assert.equal(refused?.message, UNRECOVERABLE_WAIT_MESSAGE);
    }
  }
  // The words do not promise the recovery key, and say what a restart costs.
  assert.match(UNRECOVERABLE_WAIT_MESSAGE, /can’t be opened by anything yet.*no recovery key can open it either.*everything on this agent is lost.*delete/i);
  assert.doesNotMatch(UNRECOVERABLE_WAIT_MESSAGE, /only your recovery key opens it/);
  // Neither a dialog's plain question nor its stronger one: there is nothing to confirm.
  const refused = warned(() => assertPairedOrConfirmed(a, undefined, at));
  assert.equal(unpairedPrompt(refused), null);
  assert.equal(unrecoverablePrompt(refused), null);
});

test("nothing could open the disk afterwards, past the first quarter of an hour: only with the agent's name typed", () => {
  const a: PairingBox = { role: "openclaw", name: "nora", status: "running", diskState: "none", diskPartners: null, secured: true, createdAt: ago(16), recoverable: false };
  const b: PairingBox = { ...NEW, name: "nora", createdAt: ago(20), recoverable: false };
  const stuck: PairingBox = { ...NEW, name: "nora", createdAt: ago(60 * 24 * 30), diskSeenAt: ago(600), recoverable: false };
  for (const box of [a, b, stuck]) {
    const asked = warned(() => assertPairedOrConfirmed(box, undefined, at));
    assert.equal(asked?.message, UNRECOVERABLE_WARNING);
    assert.equal((asked?.data as { confirm: string }).confirm, UNRECOVERABLE_CONFIRM);
    assert.equal(unrecoverablePrompt(asked), UNRECOVERABLE_WARNING);
    assert.equal(unpairedPrompt(asked), null);
    // A plain "go on" is not enough, nor a wrong name, nor the name without the confirmation.
    assert.equal((warned(() => assertPairedOrConfirmed(box, true, at))?.data as { confirm: string }).confirm, UNRECOVERABLE_CONFIRM);
    assert.equal((warned(() => assertPairedOrConfirmed(box, true, { now, confirmName: "Nora" }))?.data as { confirm: string }).confirm, UNRECOVERABLE_CONFIRM);
    assert.equal((warned(() => assertPairedOrConfirmed(box, undefined, { now, confirmName: "nora" }))?.data as { confirm: string }).confirm, UNRECOVERABLE_CONFIRM);
    // Confirmed with the name typed: a truly stuck agent can be dealt with.
    assert.equal(warned(() => assertPairedOrConfirmed(box, true, { now, confirmName: " nora " })), null);
  }
  assert.match(UNRECOVERABLE_WARNING, /can’t be opened by anything.*everything on this agent is lost.*Type the agent’s name/);
  assert.doesNotMatch(UNRECOVERABLE_WARNING, /only your recovery key opens it/);
  // An agent with no name on record cannot be confirmed by typing nothing.
  assert.notEqual(warned(() => assertPairedOrConfirmed({ ...b, name: null }, true, { now, confirmName: "" })), null);
});

test("recoverable, or not looked at: the plain question, as before; and a paired agent is never asked", () => {
  assert.equal((warned(() => assertPairedOrConfirmed({ ...NEW, recoverable: true }, undefined, at))?.data as { confirm: string }).confirm, UNPAIRED_CONFIRM);
  assert.equal(warned(() => assertPairedOrConfirmed({ ...NEW, recoverable: true }, true, at)), null);
  assert.equal((warned(() => assertPairedOrConfirmed(NEW, undefined, at))?.data as { confirm: string }).confirm, UNPAIRED_CONFIRM);
  assert.equal(warned(() => assertPairedOrConfirmed({ ...NEW, diskPartners: 1, recoverable: false }, undefined, at)), null);
  assert.equal(warned(() => assertPairedOrConfirmed({ ...NEW, role: "mitm", recoverable: false }, undefined, at)), null);
});

test("a tool is told one fixed sentence for an unrecoverable disk too", () => {
  for (const box of [{ ...NEW, name: "nora", recoverable: false }, { ...NEW, name: "nora", createdAt: ago(40), recoverable: false }]) {
    const r = warned(() => assertPairedOrConfirmed(box, undefined, at));
    assert.deepEqual(toolError(new ORPCError("PRECONDITION_FAILED", { message: r!.message, data: r!.data })), { code: "PRECONDITION_FAILED", reason: "disk_unrecoverable", message: UNRECOVERABLE_TOOL_MESSAGE });
  }
});

test("which recovery key: 'your recovery key' only when the box names today's key", () => {
  const today = "sha256:0006bb1c1b76749b";
  assert.equal(recoveryKeyState(today, today), "current");
  assert.equal(recoveryKeyState("sha256:9c41d07be2a35f18", today), "other");
  // An older box names none; an organization with no key on record has nothing to compare with.
  assert.equal(recoveryKeyState(null, today), "unknown");
  assert.equal(recoveryKeyState(today, null), "unknown");
  assert.equal(recoveryKeyPhrase("current"), "your recovery key");
  for (const state of ["other", "unknown", null, undefined] as const) assert.equal(recoveryKeyPhrase(state), "the recovery key you had when this agent was created");
  assert.equal(recoveryKeyPhrase("unknown", "box"), "the recovery key you had when this box was created");
  // Every question that names the key follows it, and none promises today's key for a box that did not say.
  for (const pairing of ["pairing", "lost", "silent", "unknown"] as const) {
    assert.match(unpairedWarning(pairing, "current"), /your recovery key/);
    for (const state of ["other", "unknown", undefined] as const) {
      assert.match(unpairedWarning(pairing, state), /the recovery key you had when this agent was created/);
      assert.doesNotMatch(unpairedWarning(pairing, state), /your recovery key/);
    }
  }
  assert.equal(warned(() => assertPairedOrConfirmed({ ...NEW, recoveryKey: "current" }, undefined, at))?.message, unpairedWarning("pairing", "current"));
  assert.doesNotMatch(UNPAIRED_TOOL_MESSAGE, /owner's recovery key/);
});

test("an agent that never reported, asked whether it is locked: the words follow its answer, and the name is typed whatever it says", () => {
  const silent: PairingBox = { role: "openclaw", name: "nora", status: "running", diskState: "none", diskPartners: null, secured: true, createdAt: ago(40), recoverable: false };
  // It answered that it is locked. The words say a restart then loses nothing more, but the answer
  // is not authenticated: a plain "go on" is not enough.
  for (const recoverable of [true, false]) {
    const box = { ...silent, recoverable };
    const asked = warned(() => assertPairedOrConfirmed(box, undefined, { now, probe: "locked" }));
    assert.deepEqual(asked?.data, { confirm: UNRECOVERABLE_CONFIRM, pairing: "silent", title: SAYS_LOCKED_TITLE });
    assert.equal(asked?.message, `${lockedAlreadyWarning({ recoverable })} Type the agent’s name to go on.`);
    assert.match(asked!.message, /answered that its disk is locked already.*If so.*changes nothing on the disk, and nothing on it is lost/);
    assert.doesNotMatch(asked!.message, /everything on this agent is lost/);
    assert.equal(promptTitle(asked), SAYS_LOCKED_TITLE);
    assert.equal(unrecoverablePrompt(asked), asked!.message);
    assert.equal(unpairedPrompt(asked), null);
    assert.notEqual(warned(() => assertPairedOrConfirmed(box, true, { now, probe: "locked" })), null);
    assert.notEqual(warned(() => assertPairedOrConfirmed(box, true, { now, probe: "locked", confirmName: "someone" })), null);
    assert.equal(warned(() => assertPairedOrConfirmed(box, true, { now, probe: "locked", confirmName: "nora" })), null);
  }
  assert.equal(SAYS_LOCKED_TITLE, "This agent says its disk is locked");
  assert.match(lockedAlreadyWarning({ recoverable: true, recoveryKey: "current" }), /Open it with your recovery key in the agent’s Encrypted disk section/);
  assert.match(lockedAlreadyWarning({ recoverable: true }), /Open it with the recovery key you had when this agent was created/);
  assert.doesNotMatch(lockedAlreadyWarning({ recoverable: false }), /Open it with/);
  // It did not answer: not known. The words say both cases.
  const quiet = warned(() => assertPairedOrConfirmed(silent, undefined, { now, probe: "no-answer" }));
  assert.deepEqual(quiet?.data, { confirm: UNRECOVERABLE_CONFIRM, pairing: "silent", title: SILENT_TITLE });
  assert.equal(quiet?.message, SILENT_WARNING);
  assert.match(SILENT_WARNING, /didn’t answer.*If the disk is locked already.*nothing on it is lost.*If it is still open.*would be lost.*Type the agent’s name/);
  assert.equal(promptTitle(quiet), SILENT_TITLE);
  assert.notEqual(warned(() => assertPairedOrConfirmed(silent, true, { now, probe: "no-answer" })), null);
  assert.equal(warned(() => assertPairedOrConfirmed(silent, true, { now, probe: "no-answer", confirmName: "nora" })), null);
  // It answered that its disk is open, or it was not asked (a tool call): the general question.
  for (const probe of ["open", null, undefined] as const) {
    const asked = warned(() => assertPairedOrConfirmed(silent, undefined, { now, probe }));
    assert.deepEqual([asked?.message, asked?.data], [UNRECOVERABLE_WARNING, { confirm: UNRECOVERABLE_CONFIRM, pairing: "silent" }]);
  }
  // The name typed passes whatever the box would have said: the second call does not need the answer.
  for (const probe of ["locked", "open", "no-answer", null] as const) assert.equal(warned(() => assertPairedOrConfirmed(silent, true, { now, probe, confirmName: "nora" })), null);
  // The probe is about a silent agent only: one that reported is asked as before, whatever is passed.
  assert.equal(warned(() => assertPairedOrConfirmed({ ...NEW, name: "nora", createdAt: ago(40), recoverable: false }, undefined, { now, probe: "locked" }))?.message, UNRECOVERABLE_WARNING);
  assert.equal((warned(() => assertPairedOrConfirmed({ ...NEW, createdAt: ago(40), recoverable: true }, undefined, { now, probe: "locked" }))?.data as { confirm: string }).confirm, UNPAIRED_CONFIRM);
  // Any other heading is not taken off an error.
  assert.equal(promptTitle({ data: { title: "Anything" } }), null);
  assert.equal(promptTitle(new Error("x")), null);
});

test("hard reboot does not ask again when its caller already asked with the database", async () => {
  const silent: HardRebootTarget = { id: "vm-1", name: "nora", status: "running", hetznerServerId: 7, role: "openclaw", diskState: "none", diskPartners: null, secured: true, createdAt: ago(40), diskRecoveryBlob: null, diskUnlockIdentity: null };
  const rebooted: number[] = [];
  const reboot = async (n: number) => void rebooted.push(n);
  // On its own it asks, and a plain "go on" is not enough for a disk nothing could open.
  await assert.rejects(hardRebootBox(silent, { reboot, confirmUnpaired: true }), (e: { data?: { confirm?: string } }) => e.data?.confirm === UNRECOVERABLE_CONFIRM);
  assert.deepEqual(rebooted, []);
  // The admin's path and the agent's page asked first (`confirmPairing`), with the box's own answer:
  // asking here again, without that answer, could contradict it.
  await hardRebootBox(silent, { reboot, confirmUnpaired: true, pairingAsked: true });
  assert.deepEqual(rebooted, [7]);
  // It still refuses what no confirmation covers.
  await assert.rejects(hardRebootBox({ ...silent, hetznerServerId: null }, { reboot, pairingAsked: true }), /no server to reboot/);
  assert.deepEqual(rebooted, [7]);
});

test("the snapshot warnings and the 'not paired' badge say what could open the disk, or that nothing could", () => {
  for (const text of [unpairedSnapshotWarning({ recoverable: true, recoveryKey: "current" }), unpairedRestoreWarning({ recoverable: true, recoveryKey: "current" })]) assert.match(text, /comes back locked and only your recovery key opens it/);
  for (const text of [unpairedSnapshotWarning({ recoverable: true }), unpairedRestoreWarning({ recoverable: true }), unpairedSnapshotWarning(), unpairedRestoreWarning()]) assert.match(text, /only the recovery key you had when this agent was created opens it/);
  for (const text of [unpairedSnapshotWarning({ recoverable: false, recoveryKey: "current" }), unpairedRestoreWarning({ recoverable: false })]) {
    assert.match(text, /comes back locked\. Nothing can open it, and its data is lost/);
    assert.doesNotMatch(text, /recovery key/);
  }
  assert.match(lostBadgeTitle(true), /only the recovery key you had when this agent was created would open it/);
  assert.match(lostBadgeTitle(false), /no recovery key can open it yet\. Don’t restart its server/);
  assert.doesNotMatch(lostBadgeTitle(false), /only .* would open it/);
});

test("a tool call is told apart from a person's click, so that it never makes the console ask a box", async () => {
  const { viaTool, TOOL_HEADER } = await import("@/lib/orpc");
  assert.equal(viaTool({ headers: new Headers() }), false);
  assert.equal(viaTool({}), false);
  // The console's WebMCP tools send the header; the MCP server's calls carry a principal.
  assert.equal(viaTool({ headers: new Headers({ [TOOL_HEADER]: "1" }) }), true);
  assert.equal(viaTool({ headers: new Headers({ [TOOL_HEADER]: "0" }) }), false);
  assert.equal(viaTool({ headers: new Headers(), principal: { kind: "agent", organizationId: "o", vmId: "v" } }), true);
});
