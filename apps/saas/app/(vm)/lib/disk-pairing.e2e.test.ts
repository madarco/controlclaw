/**
 * DB-backed test for the pairing question on the actions that power an agent's server off
 * (docs/features/disk-encryption.md, "A new agent pairs its disk"): Stop, and the system admin's
 * Hard reboot, with real rows. Hetzner is stood in for.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(vm)/lib/disk-pairing.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { cuid, db, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { event } from "@/lib/db/schema/events";
import { vm } from "@/lib/db/schema/vm";
import { LUKS_SEAL_VECTOR } from "@controlclaw/backup-envelope";
import { orgBackupSettings } from "@/lib/db/schema/backups";
import { SAYS_LOCKED_TITLE, promptTitle, SILENT_TITLE, SILENT_WARNING, UNRECOVERABLE_WARNING, unpairedPrompt, unrecoverablePrompt } from "./disk-pairing";
import { confirmPairing, recoveryKeyOf, SILENT_PROBE_MS } from "./disk-pairing.server";
import { runGetDiskStatus } from "./disk.server";
import { hardRebootBox, loadHardRebootTarget } from "./hard-reboot.server";
import { runPauseVm } from "./pause.server";

let fails = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
}

async function main() {
  const ORG = await createThrowawayOrg("pairing");
  const OTHER = await createThrowawayOrg("pairing-other");
  const owner = { userId: "u-owner", memberRole: "owner" };
  const off: number[] = [];
  const deps = { powerOff: async (id: number) => void off.push(id) };
  let server = 9000;
  const make = async (over: Partial<typeof vm.$inferInsert> = {}) => {
    const id = cuid();
    await db.insert(vm).values({ id, organizationId: ORG, name: `pair-${id.slice(0, 6)}`, provider: "hetzner", status: "running", role: "openclaw", secured: true, ramGb: 4, zone: "eu", serverType: "cx23",
      // Recoverable unless a test says otherwise: the console holds the sealed passphrase and a report was accepted.
      diskRecoveryBlob: { v: 1 } as never, diskUnlockIdentity: "-----BEGIN PUBLIC KEY-----test", // Made before disks were encrypted unless a test says otherwise: such a box has nothing to pair.
      hetznerServerId: ++server, createdAt: new Date("2026-09-01T00:00:00Z"), ...over });
    return id;
  };
  const statusOf = async (id: string) => (await db.query.vm.findFirst({ where: eq(vm.id, id), columns: { status: true } }))?.status;
  const asked = (p: Promise<unknown>, words: RegExp) => assert.rejects(p, (e: unknown) => words.test(unpairedPrompt(e) ?? ""));

  await check("Stop: an agent whose disk is not paired is asked about first, and nothing is powered off", async () => {
    const id = await make({ diskState: "unlocked", diskPartners: 0, diskSeenAt: new Date(), createdAt: new Date(Date.now() - 7 * 60_000) });
    await asked(runPauseVm(ORG, owner, { id }, deps), /not paired with your firewall yet.*comes back locked.*recovery key/);
    assert.deepEqual([off, await statusOf(id)], [[], "running"]);
    // Confirmed: done, and the event says the warning was read.
    const stopped = await runPauseVm(ORG, owner, { id, confirmUnpaired: true }, deps);
    assert.deepEqual([off.length, stopped?.status, await statusOf(id)], [1, "off", "off"]);
    const said = (await db.select().from(event).where(eq(event.organizationId, ORG))).filter((e) => e.type === "vm.paused");
    assert.deepEqual(said.map((e) => e.payload), [{ vmId: id, reason: "person", confirmedUnpaired: true }]);
  });

  await check("Stop: a paired agent, one that does not report the count, and a plain disk are stopped without a question", async () => {
    off.length = 0;
    for (const over of [{ diskState: "unlocked" as const, diskPartners: 1, diskSeenAt: new Date() }, { diskState: "unlocked" as const, diskPartners: null }, { diskState: "none" as const, secured: false }]) {
      const id = await make(over);
      assert.equal((await runPauseVm(ORG, owner, { id }, deps))?.status, "off");
    }
    assert.equal(off.length, 3);
  });

  await check("Stop: an older agent with a fresh 0 is told its disk is no longer paired, and one that never reported that it may be locked", async () => {
    off.length = 0;
    const lost = await make({ diskState: "unlocked", diskPartners: 0, diskSeenAt: new Date(), createdAt: new Date(Date.now() - 30 * 24 * 3600_000) });
    await asked(runPauseVm(ORG, owner, { id: lost }, deps), /no longer paired with your firewall.*Firewall page/);
    const never = await make({ diskState: "none", createdAt: new Date(Date.now() - 40 * 60_000) });
    await asked(runPauseVm(ORG, owner, { id: never }, deps), /said nothing about its disk since it was created/);
    assert.equal(off.length, 0);
  });

  await check("Stop: a hung agent that last said 0 long ago is asked about in other words, and can be stopped", async () => {
    off.length = 0;
    const id = await make({ diskState: "unlocked", diskPartners: 0, diskSeenAt: new Date(Date.now() - 3 * 3600_000), createdAt: new Date(Date.now() - 90 * 24 * 3600_000) });
    await asked(runPauseVm(ORG, owner, { id }, deps), /last said that its disk is not paired.*has not reported since/);
    assert.equal((await runPauseVm(ORG, owner, { id, confirmUnpaired: true }, deps))?.status, "off");
    assert.equal(off.length, 1);
  });

  await check("Stop: a new agent that has said nothing yet is asked about; with disk encryption switched off it is not", async () => {
    off.length = 0;
    const id = await make({ diskState: "none", createdAt: new Date(Date.now() - 6 * 60_000) });
    await asked(runPauseVm(ORG, owner, { id }, deps), /not paired with your firewall yet/);
    // Confirmed: stopped, and written down as unpaired, since a box stopped this early cannot say so itself.
    // Only for a box whose software reports the count: its own next report is what corrects the 0.
    const silent = await make({ diskState: "none", createdAt: new Date(Date.now() - 6 * 60_000), software: { agent: null, release: null, openclaw: null, features: ["disk_partners"] } });
    assert.equal((await runPauseVm(ORG, owner, { id: silent, confirmUnpaired: true }, deps))?.status, "off");
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, silent), columns: { diskPartners: true } }))?.diskPartners, 0);
    // A box on software from before this (the console deployed first): stopped on confirm, and no 0 is left behind.
    const older = await make({ diskState: "none", createdAt: new Date(Date.now() - 6 * 60_000), software: { agent: null, release: null, openclaw: null, features: ["skills_start"] } });
    assert.equal((await runPauseVm(ORG, owner, { id: older, confirmUnpaired: true }, deps))?.status, "off");
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, older), columns: { diskPartners: true } }))?.diskPartners, null);
    // A confirmation that was not needed writes nothing.
    const paired = await make({ diskState: "unlocked", diskPartners: null });
    await runPauseVm(ORG, owner, { id: paired, confirmUnpaired: true }, deps);
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, paired), columns: { diskPartners: true } }))?.diskPartners, null);
    // A provision that failed in its first half hour has nothing pairing.
    const failed = await make({ diskState: "none", status: "error", createdAt: new Date(Date.now() - 6 * 60_000) });
    assert.equal((await runPauseVm(ORG, owner, { id: failed }, deps))?.status, "off");
    const was = process.env.ENABLE_DISK_ENCRYPTION;
    process.env.ENABLE_DISK_ENCRYPTION = "false";
    try {
      assert.equal((await runPauseVm(ORG, owner, { id }, deps))?.status, "off");
    } finally {
      if (was === undefined) delete process.env.ENABLE_DISK_ENCRYPTION;
      else process.env.ENABLE_DISK_ENCRYPTION = was;
    }
    assert.equal(off.length, 5);
  });

  await check("Stop: the firewall is not asked this, a member cannot stop or confirm, and another organization's agent is not found", async () => {
    off.length = 0;
    const firewall = await make({ role: "mitm", diskState: "unlocked", diskPartners: 0, diskSeenAt: new Date() });
    assert.equal((await runPauseVm(ORG, owner, { id: firewall }, deps))?.status, "off");
    const id = await make({ diskState: "unlocked", diskPartners: 0, diskSeenAt: new Date() });
    await assert.rejects(runPauseVm(ORG, { userId: "u-member", memberRole: "member" }, { id, confirmUnpaired: true }, deps), /Only owners and admins/);
    await assert.rejects(runPauseVm(OTHER, owner, { id, confirmUnpaired: true }, deps), /This agent no longer exists/);
    assert.equal(off.length, 1);
  });

  await check("case (a), no report accepted yet: refused in the first quarter of an hour, then only with the agent's name typed", async () => {
    off.length = 0;
    const none = { diskState: "none" as const, diskRecoveryBlob: null, diskUnlockIdentity: null };
    const young = await make({ ...none, createdAt: new Date(Date.now() - 6 * 60_000) });
    for (const input of [{ id: young }, { id: young, confirmUnpaired: true }, { id: young, confirmUnpaired: true, confirmName: `pair-${young.slice(0, 6)}` }]) {
      await assert.rejects(runPauseVm(ORG, owner, input, deps), (e: { message?: string; data?: { confirm?: string } }) => e.data?.confirm === "disk-unrecoverable-wait" && /can’t be opened by anything yet.*everything on this agent is lost/.test(e.message ?? ""));
    }
    assert.deepEqual([off.length, await statusOf(young)], [0, "running"]);
    // Past the quarter of an hour it is the agent that never reported, which is asked itself first: the next test. Here it does not answer.
    const stuck = await make({ ...none, createdAt: new Date(Date.now() - 40 * 60_000) });
    const strong = (p: Promise<unknown>) => assert.rejects(p, (e: { message?: string; data?: { confirm?: string } }) => e.data?.confirm === "disk-unrecoverable" && /Type the agent’s name/.test(e.message ?? ""));
    const quiet = { ...deps, probe: async () => null };
    await strong(runPauseVm(ORG, owner, { id: stuck }, quiet));
    await strong(runPauseVm(ORG, owner, { id: stuck, confirmUnpaired: true }, quiet));
    await strong(runPauseVm(ORG, owner, { id: stuck, confirmUnpaired: true, confirmName: "not-its-name" }, quiet));
    assert.equal(off.length, 0);
    assert.equal((await runPauseVm(ORG, owner, { id: stuck, confirmUnpaired: true, confirmName: `pair-${stuck.slice(0, 6)}` }, quiet))?.status, "off");
    assert.equal(off.length, 1);
  });

  await check("case (b), reported with no partner and nothing sealed: the same, and with the passphrase sealed it is the plain question", async () => {
    off.length = 0;
    const lost = { diskState: "unlocked" as const, diskPartners: 0, diskSeenAt: new Date(), diskRecoveryBlob: null };
    const young = await make({ ...lost, createdAt: new Date(Date.now() - 6 * 60_000) });
    await assert.rejects(runPauseVm(ORG, owner, { id: young, confirmUnpaired: true }, deps), (e: { data?: { confirm?: string } }) => e.data?.confirm === "disk-unrecoverable-wait");
    const older = await make({ ...lost, createdAt: new Date(Date.now() - 3 * 3600_000) });
    await assert.rejects(runPauseVm(ORG, owner, { id: older, confirmUnpaired: true }, deps), (e: { message?: string; data?: { confirm?: string } }) => e.data?.confirm === "disk-unrecoverable" && !/only your recovery key opens it/.test(e.message ?? ""));
    assert.equal((await runPauseVm(ORG, owner, { id: older, confirmUnpaired: true, confirmName: `pair-${older.slice(0, 6)}` }, deps))?.status, "off");
    // Once the box has sealed its passphrase to the recovery key, the recovery key is a way back: the plain question.
    const sealed = await make({ ...lost, diskRecoveryBlob: { v: 1 } as never, createdAt: new Date(Date.now() - 6 * 60_000) });
    await asked(runPauseVm(ORG, owner, { id: sealed }, deps), /only the recovery key you had when this agent was created opens it/);
    assert.equal((await runPauseVm(ORG, owner, { id: sealed, confirmUnpaired: true }, deps))?.status, "off");
    assert.equal(off.length, 2);
  });

  await check("the system admin's Hard reboot reads the disk's state: asked first, done when confirmed", async () => {
    const id = await make({ diskState: "unlocked", diskPartners: 0, diskSeenAt: new Date(), createdAt: new Date(Date.now() - 7 * 60_000) });
    const box = await loadHardRebootTarget(id);
    assert.deepEqual([box?.diskState, box?.diskPartners, box?.role, box?.secured, box?.organizationId, box?.diskSeenAt instanceof Date, box?.createdAt instanceof Date], ["unlocked", 0, "openclaw", true, ORG, true, true]);
    // The two columns "recoverable" is read from are loaded, so the admin's question is the honest one.
    assert.deepEqual([box?.diskRecoveryBlob, typeof box?.diskUnlockIdentity], [{ v: 1 }, "string"]);
    const bare = await loadHardRebootTarget(await make({ diskState: "unlocked", diskPartners: 0, diskSeenAt: new Date(), diskRecoveryBlob: null, createdAt: new Date(Date.now() - 40 * 60_000) }));
    await assert.rejects(hardRebootBox(bare!, { reboot: async () => assert.fail("rebooted"), confirmUnpaired: true }), (e: { data?: { confirm?: string } }) => e.data?.confirm === "disk-unrecoverable");
    const rebooted: number[] = [];
    const reboot = async (n: number) => void rebooted.push(n);
    await asked(hardRebootBox(box!, { reboot }), /not paired with your firewall yet/);
    assert.deepEqual(rebooted, []);
    await hardRebootBox(box!, { reboot, confirmUnpaired: true });
    assert.equal(rebooted.length, 1);
    assert.equal(await loadHardRebootTarget("no-such-box"), null);
  });

  const lockedAnswer = (sealed: unknown) => ({ locked: true, bootId: "boot", unlockPublicKey: "k", signature: "s", identityPublicKey: "pem", identityFingerprint: "f", recoverySealed: sealed != null, sealed });

  await check("an agent that never reported is asked whether it is locked: once per action, and the name is typed whatever it answers", async () => {
    off.length = 0;
    const none = { diskState: "none" as const, diskRecoveryBlob: null, diskUnlockIdentity: null, createdAt: new Date(Date.now() - 40 * 60_000) };
    const nameOf = (id: string) => `pair-${id.slice(0, 6)}`;
    const strong = (title: string, words: RegExp) => (e: unknown) => promptTitle(e) === title && words.test(unrecoverablePrompt(e) ?? "") && unpairedPrompt(e) === null;
    // It answers locked, with its sealed passphrase: the words say nothing is lost if so, and the name is still typed.
    const locked = await make(none);
    const asks: Array<{ id: string; timeoutMs?: number }> = [];
    const answering = { ...deps, probe: async (_org: string, id: string, opts?: { timeoutMs?: number }) => (asks.push({ id, ...opts }), lockedAnswer({ v: 1, to: LUKS_SEAL_VECTOR.recoveryKeyTag }) as never) };
    await assert.rejects(runPauseVm(ORG, owner, { id: locked }, answering), strong(SAYS_LOCKED_TITLE, /answered that its disk is locked already.*nothing on it is lost.*Open it with the recovery key you had when this agent was created.*Type the agent’s name/));
    // Asked once, and not waited for longer than a person waits for a button.
    assert.deepEqual([asks, off.length], [[{ id: locked, timeoutMs: SILENT_PROBE_MS }], 0]);
    assert.equal(SILENT_PROBE_MS, 5_000);
    // A plain "go on" is not enough: the answer is the box's own word. That call asks again, since it still has words to choose.
    await assert.rejects(runPauseVm(ORG, owner, { id: locked, confirmUnpaired: true }, answering), strong(SAYS_LOCKED_TITLE, /Type the agent’s name/));
    assert.equal(asks.length, 2);
    // With the name typed it goes on, and the box is not asked a second time for it.
    assert.equal((await runPauseVm(ORG, owner, { id: locked, confirmUnpaired: true, confirmName: nameOf(locked) }, answering))?.status, "off");
    assert.deepEqual([asks.length, off.length], [2, 1]);

    // First it answers locked, then it stops answering: the second question says it is not known, and the name still decides.
    const flaky = await make(none);
    let turn = 0;
    const changing = { ...deps, probe: async () => (turn++ === 0 ? (lockedAnswer({ v: 1 }) as never) : null) };
    await assert.rejects(runPauseVm(ORG, owner, { id: flaky }, changing), strong(SAYS_LOCKED_TITLE, /locked already/));
    await assert.rejects(runPauseVm(ORG, owner, { id: flaky, confirmUnpaired: true }, changing), (e: unknown) => unrecoverablePrompt(e) === SILENT_WARNING && promptTitle(e) === SILENT_TITLE);
    assert.equal(await statusOf(flaky), "running");
    assert.equal((await runPauseVm(ORG, owner, { id: flaky, confirmUnpaired: true, confirmName: nameOf(flaky) }, changing))?.status, "off");
    assert.equal(turn, 2, "the call with the name typed did not ask the box");

    // It answers locked and nothing was ever sealed: no key is promised.
    const bare = await make(none);
    await assert.rejects(runPauseVm(ORG, owner, { id: bare }, { ...deps, probe: async () => lockedAnswer(null) as never }), (e: unknown) => promptTitle(e) === SAYS_LOCKED_TITLE && /Nothing here can open it yet/.test(unrecoverablePrompt(e) ?? "") && !/Open it with/.test(unrecoverablePrompt(e) ?? ""));
    // It answers that its disk is open (newer software): the general question, which is the true one.
    await assert.rejects(runPauseVm(ORG, owner, { id: bare }, { ...deps, probe: async () => ({ locked: false }) as never }), (e: unknown) => unrecoverablePrompt(e) === UNRECOVERABLE_WARNING && promptTitle(e) === null);
    // A tool call never asks the box: it gets the fixed refusal whatever the box would say.
    await assert.rejects(runPauseVm(ORG, owner, { id: bare }, { ...deps, noProbe: true, probe: async () => assert.fail("a tool call asked the box") }), (e: { data?: { confirm?: string } }) => e.data?.confirm === "disk-unrecoverable" && unrecoverablePrompt(e) === UNRECOVERABLE_WARNING);
    // An agent that reported is never asked itself.
    const reported = await make({ diskState: "unlocked", diskPartners: 0, diskSeenAt: new Date(), createdAt: new Date(Date.now() - 40 * 60_000) });
    await asked(runPauseVm(ORG, owner, { id: reported }, { ...deps, probe: async () => assert.fail("a reporting agent was probed") }), /not paired with your firewall yet/);
    assert.equal(off.length, 2);
  });

  await check("the admin's Hard reboot of an agent that never reported: asked once with the box's answer, and not again inside the reboot", async () => {
    const id = await make({ diskState: "none", diskRecoveryBlob: null, diskUnlockIdentity: null, createdAt: new Date(Date.now() - 40 * 60_000) });
    const box = (await loadHardRebootTarget(id))!;
    const rebooted: number[] = [];
    const reboot = async (n: number) => void rebooted.push(n);
    const probe = async () => lockedAnswer({ v: 1 }) as never;
    // What `admin.rpc.ts` does: `confirmPairing`, then `hardRebootBox` with `pairingAsked`.
    await assert.rejects(confirmPairing(box, undefined, undefined, { probe }), (e: unknown) => promptTitle(e) === SAYS_LOCKED_TITLE);
    await assert.rejects(confirmPairing(box, true, "not-its-name", { probe }), (e: unknown) => promptTitle(e) === SAYS_LOCKED_TITLE);
    await confirmPairing(box, true, box.name, { probe: async () => assert.fail("asked again with the name typed") });
    await hardRebootBox(box, { reboot, confirmUnpaired: true, confirmName: box.name, pairingAsked: true });
    assert.deepEqual(rebooted, [box.hetznerServerId]);
    // Without the flag the reboot asks by itself, so a caller that forgot `confirmPairing` is not let through.
    await assert.rejects(hardRebootBox(box, { reboot, confirmUnpaired: true }), (e: { data?: { confirm?: string } }) => e.data?.confirm === "disk-unrecoverable");
    assert.equal(rebooted.length, 1);
  });

  await check("which recovery key a box is sealed to: stored with its blob, compared with the organization's key of today", async () => {
    const today = LUKS_SEAL_VECTOR.recoveryKeyTag;
    // No recovery key on record: nothing to compare with.
    assert.deepEqual(await recoveryKeyOf(ORG, { v: 1, to: today }), { sealedTo: today, state: "unknown" });
    await db.insert(orgBackupSettings).values({ organizationId: ORG, recoveryPublicKey: LUKS_SEAL_VECTOR.recoveryPublicKey });
    assert.deepEqual(await recoveryKeyOf(ORG, { v: 1, to: today }), { sealedTo: today, state: "current" });
    assert.deepEqual(await recoveryKeyOf(ORG, { v: 1, to: "sha256:9c41d07be2a35f18" }), { sealedTo: "sha256:9c41d07be2a35f18", state: "other" });
    // An older box names none, and a tag that is not one is not shown.
    assert.deepEqual(await recoveryKeyOf(ORG, { v: 1 }), { sealedTo: null, state: "unknown" });
    assert.deepEqual(await recoveryKeyOf(ORG, { v: 1, to: "<b>x</b>" }), { sealedTo: null, state: "unknown" });
    assert.deepEqual(await recoveryKeyOf(ORG, null), { sealedTo: null, state: "unknown" });

    const unpaired = { diskState: "unlocked" as const, diskPartners: 0, diskSeenAt: new Date(), createdAt: new Date(Date.now() - 7 * 60_000) };
    // Sealed to today's key: "your recovery key". To a replaced one, or not said: the key of the day it was made.
    const current = await make({ ...unpaired, diskRecoveryBlob: { v: 1, to: today } as never });
    await asked(runPauseVm(ORG, owner, { id: current }, deps), /only your recovery key opens it/);
    for (const blob of [{ v: 1, to: "sha256:9c41d07be2a35f18" }, { v: 1 }]) {
      const id = await make({ ...unpaired, diskRecoveryBlob: blob as never });
      await asked(runPauseVm(ORG, owner, { id }, deps), /only the recovery key you had when this agent was created opens it/);
    }
    // The agent's Encrypted disk section shows it.
    const view = await runGetDiskStatus(ORG, current);
    assert.deepEqual([view?.sealedTo, view?.recoveryKey, view?.recoverable, view?.note], [today, "current", true, "pairing"]);
    const replaced = await runGetDiskStatus(ORG, await make({ ...unpaired, diskRecoveryBlob: { v: 1, to: "sha256:9c41d07be2a35f18" } as never }));
    assert.deepEqual([replaced?.sealedTo, replaced?.recoveryKey], ["sha256:9c41d07be2a35f18", "other"]);
    const older = await runGetDiskStatus(ORG, await make({ diskState: "unlocked", diskPartners: 1, diskSeenAt: new Date() }));
    assert.deepEqual([older?.sealedTo, older?.recoveryKey, older?.note], [null, "unknown", null]);
    // Nothing sealed, or no report accepted: not recoverable, which is what the section's words follow.
    const nothing = await runGetDiskStatus(ORG, await make({ ...unpaired, diskRecoveryBlob: null }));
    assert.deepEqual([nothing?.recoverable, nothing?.recoverySealed], [false, false]);
    assert.equal(await runGetDiskStatus(OTHER, current), null);
  });

  await db.delete(vm).where(eq(vm.organizationId, ORG));
  await deleteThrowawayOrg(ORG);
  await deleteThrowawayOrg(OTHER);
  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  await pool.end();
  process.exit(fails ? 1 : 0);
}

void main();
