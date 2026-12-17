import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, user } from "@/lib/db/schema/auth";
import { firewallCommand, vm, type VmCodeRecipients, type VmUpdateState } from "@/lib/db/schema/vm";
import { orgUpdateSettings } from "@/lib/db/schema/auto-updates";
import { agentUpdateChange } from "@/lib/db/schema/agent-updates";
import { updateBatch } from "@/lib/db/schema/update-all";
import { createDefaultUpdateSettings } from "./auto-update-default";
import {
  disableAutoUpdate,
  enableAutoUpdate,
  getAutoUpdate,
  onAutoUpdateCommandResult,
  proposeAutoUpdateFromBeat,
} from "./auto-update.server";

/**
 * A new firewall for an organization that has automatic updates on (docs/features/auto-updates.md#a-new-firewall).
 *
 * The owner deleted the last agent, the firewall went with it and took the standing permission
 * along; the next agent brought up a new firewall that reports no permission, while the console's
 * `auto_update` stayed true. Every nightly run was then refused with "Automatic updates are off."
 * The console now asks the new firewall again (first use with nobody to send a code to, else one
 * code), once per firewall, and says so instead of "on" until the firewall has it.
 */

const state = (over: Partial<VmUpdateState> = {}): VmUpdateState => ({
  supported: true,
  updateAll: true,
  autoUpdate: true,
  autoUpdateConfirmedAt: null,
  progress: null,
  at: new Date().toISOString(),
  ...over,
});

const recipients = (n: number): VmCodeRecipients => ({
  approved: Array.from({ length: n }, (_, i) => ({
    connectionId: `conn-${i}`,
    type: "telegram",
    connectionLabel: "@bot",
    senderId: `${100 + i}`,
    senderLabel: "Owner",
    at: new Date().toISOString(),
    vmId: null,
    agentName: null,
  })),
  at: new Date().toISOString(),
});

/** An organization whose console has automatic updates on since October, and a firewall that just came up. */
async function setup(prefix: string, userId: string, updateState: VmUpdateState, codeRecipients: VmCodeRecipients) {
  const org = await createThrowawayOrg(prefix);
  await db.insert(member).values({ id: cuid(), organizationId: org, userId, role: "owner" });
  await db.insert(orgUpdateSettings).values({
    organizationId: org,
    autoUpdate: true,
    autoUpdateConfirmedAt: new Date("2026-10-05T10:00:00Z"),
    timezone: "Europe/Rome",
  });
  const id = cuid();
  await db.insert(vm).values({
    id,
    organizationId: org,
    name: `${prefix}-fw`,
    provider: "hetzner",
    status: "running",
    role: "mitm",
    secured: true,
    ramGb: 4,
    zone: "eu",
    serverType: "cx23",
    lastSeenAt: new Date(),
    diskState: "none",
    updateState,
    codeRecipients,
  });
  return { org, box: { id, organizationId: org, status: "running" as const, updateState, codeRecipients } };
}

const proposals = (org: string) =>
  db.query.firewallCommand.findMany({ where: and(eq(firewallCommand.organizationId, org), eq(firewallCommand.action, "auto-update.propose")) });
const settingsOf = (org: string) => db.query.orgUpdateSettings.findFirst({ where: eq(orgUpdateSettings.organizationId, org) });

async function main() {
  const userId = `test-user-regrant-${cuid().slice(0, 8)}`;
  await db.insert(user).values({ id: userId, name: "Regrant owner", email: `${userId}@test.example.com` });
  const owner = { userId, memberRole: "owner" };
  const orgs: string[] = [];
  try {
    // A fresh firewall with nobody to send a code to: it writes the permission on first use.
    const a = await setup("regrant-tofu", userId, state({ updateTofu: true }), recipients(0));
    orgs.push(a.org);

    // The console shows what the firewall reports, and the last nightly run with its reason.
    const batchId = cuid();
    await db.insert(updateBatch).values({
      id: batchId,
      organizationId: a.org,
      kind: "auto",
      summary: "Update the software on 2 boxes",
      status: "failed",
      error: "Automatic updates are off.",
      createdAt: new Date("2026-11-12T02:11:00Z"),
    });
    await db.update(orgUpdateSettings).set({ lastAutoRunAt: new Date("2026-11-12T02:11:00Z"), lastAutoBatchId: batchId }).where(eq(orgUpdateSettings.organizationId, a.org));
    let view = await getAutoUpdate(a.org, owner);
    assert.equal(view.autoUpdate, true);
    assert.equal(view.supported, true);
    assert.equal(view.firewallConfirmedAt, null, "the new firewall reports no permission");
    assert.deepEqual(view.lastRun, { at: "2026-11-12T02:11:00.000Z", status: "failed", error: "Automatic updates are off." });

    // Not asked while the firewall is not running, too old, or already holds a permission.
    assert.equal(await proposeAutoUpdateFromBeat({ ...a.box, status: "creating" }), null);
    assert.equal(await proposeAutoUpdateFromBeat({ ...a.box, updateState: state({ autoUpdate: false }) }), null);
    assert.equal(await proposeAutoUpdateFromBeat({ ...a.box, updateState: state({ updateTofu: true, autoUpdateConfirmedAt: new Date().toISOString() }) }), null);
    // An older firewall (no first use) with nobody to send a code to would refuse: nothing asked.
    assert.equal(await proposeAutoUpdateFromBeat({ ...a.box, updateState: state() }), null);
    assert.equal((await proposals(a.org)).length, 0);

    const asked = await proposeAutoUpdateFromBeat(a.box);
    assert.ok(asked, "the beat asks the new firewall again");
    const change = await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, asked.changeId) });
    assert.equal(change?.purpose, "auto_enable");
    assert.equal(change?.vmId, a.box.id);
    assert.equal(change?.requestedByUserId, userId, "in the owner's name");
    assert.equal((await proposals(a.org)).length, 1);
    assert.equal(await proposeAutoUpdateFromBeat(a.box), null, "one request at a time");

    const confirmedAt = new Date().toISOString();
    await onAutoUpdateCommandResult(
      { id: a.box.id, organizationId: a.org },
      { action: "auto-update.propose", payload: { changeId: asked.changeId }, result: { status: "applied", data: { confirmedAt, tofu: true } } },
    );
    const after = await settingsOf(a.org);
    assert.equal(after?.autoUpdate, true);
    assert.equal(after?.autoUpdateConfirmedAt?.toISOString(), confirmedAt, "the new permission's time");
    assert.equal(after?.timezone, "Europe/Rome", "the window is kept");
    assert.equal((await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, asked.changeId) }))?.status, "applied");
    assert.equal(await proposeAutoUpdateFromBeat({ ...a.box, updateState: state({ updateTofu: true, autoUpdateConfirmedAt: confirmedAt }) }), null, "nothing once it holds it");
    // Its next beat may still say none, a moment after the grant: not asked again so soon.
    assert.equal(await proposeAutoUpdateFromBeat(a.box, new Date(Date.now() + 2 * 60_000)), null, "the beat catches up first");
    // It had the permission and lost it in place (its store was reset): asked once more.
    const lost = await proposeAutoUpdateFromBeat(a.box, new Date(Date.now() + 11 * 60_000));
    assert.ok(lost, "a firewall that loses the permission again is asked again");
    await db.update(agentUpdateChange).set({ status: "failed", error: "No" }).where(eq(agentUpdateChange.id, lost.changeId));

    // A firewall that keeps refusing before any code is asked a bounded number of times.
    const r = await setup("regrant-refuses", userId, state({ updateTofu: true }), recipients(0));
    orgs.push(r.org);
    let tries = 0;
    for (let i = 0; i < 10; i++) {
      const at = new Date(Date.now() + i * 11 * 60_000);
      const got = await proposeAutoUpdateFromBeat(r.box, at);
      if (!got) break;
      tries++;
      await db.update(agentUpdateChange).set({ status: "failed", error: "No channel", createdAt: at }).where(eq(agentUpdateChange.id, got.changeId));
    }
    assert.equal(tries, 6, "six requests, an hour apart in all, then the pages' button");

    // Somebody gets codes: one code, never a second by itself.
    const b = await setup("regrant-code", userId, state(), recipients(1));
    orgs.push(b.org);
    const bAsked = await proposeAutoUpdateFromBeat(b.box);
    assert.ok(bAsked);
    // The firewall could not take it before sending a code: tried again, spaced out.
    await onAutoUpdateCommandResult(
      { id: b.box.id, organizationId: b.org },
      { action: "auto-update.propose", payload: { changeId: bAsked.changeId }, result: { status: "error", message: "No channel" } },
    );
    assert.equal(await proposeAutoUpdateFromBeat(b.box, new Date(Date.now() + 5 * 60_000)), null, "spaced out");
    const bAgain = await proposeAutoUpdateFromBeat(b.box, new Date(Date.now() + 11 * 60_000));
    assert.ok(bAgain, "asked again after 10 minutes");
    await onAutoUpdateCommandResult(
      { id: b.box.id, organizationId: b.org },
      {
        action: "auto-update.propose",
        payload: { changeId: bAgain.changeId },
        result: { status: "awaiting_code", data: { sentVia: "telegram", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 } },
      },
    );
    view = await getAutoUpdate(b.org, owner);
    assert.equal(view.pending?.status, "awaiting_code", "the Overview asks for the code");
    assert.equal(view.autoUpdate, true, "still on in the console while the code waits");
    await db.update(agentUpdateChange).set({ status: "expired", error: "The code expired" }).where(eq(agentUpdateChange.id, bAgain.changeId));
    assert.equal(await proposeAutoUpdateFromBeat(b.box, new Date(Date.now() + 2 * 60 * 60_000)), null, "an expired code is not sent again by itself");
    assert.equal((await proposals(b.org)).length, 2);

    // The owner presses Confirm again: allowed although the console already has updates on.
    await db.update(vm).set({ updateState: state() }).where(eq(vm.id, b.box.id));
    const manual = await enableAutoUpdate(b.org, owner);
    assert.ok(manual.changeId);
    assert.equal((await proposals(b.org)).length, 3);
    await assert.rejects(() => enableAutoUpdate(b.org, owner), /already enabled or waiting/, "one request at a time");
    // A new firewall later (another rebuild) is asked again: the count is per firewall.
    await db.update(agentUpdateChange).set({ status: "cancelled" }).where(eq(agentUpdateChange.id, manual.changeId));
    const rebuilt = cuid();
    // One firewall per organization: the old row goes, as the teardown deletes it.
    await db.delete(vm).where(eq(vm.id, b.box.id));
    await db.insert(vm).values({
      id: rebuilt,
      organizationId: b.org,
      name: "regrant-code-fw2",
      provider: "hetzner",
      status: "running",
      role: "mitm",
      secured: true,
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
      lastSeenAt: new Date(),
      diskState: "none",
      updateState: state(),
      codeRecipients: recipients(1),
    });
    assert.ok(await proposeAutoUpdateFromBeat({ ...b.box, id: rebuilt }), "a second new firewall gets its own request");

    // A firewall that holds the permission: turning on again is refused as before.
    const c = await setup("regrant-held", userId, state({ autoUpdateConfirmedAt: new Date().toISOString() }), recipients(1));
    orgs.push(c.org);
    await assert.rejects(() => enableAutoUpdate(c.org, owner), /already enabled/);
    assert.equal(await proposeAutoUpdateFromBeat(c.box), null);
    // Granted between two beats (first use): the console's newer grant counts, so the pages do not
    // say "confirm again" and a press does not ask for a second permission.
    const beatAt = new Date(Date.now() - 30_000).toISOString();
    await db.update(vm).set({ updateState: state({ at: beatAt }) }).where(eq(vm.id, c.box.id));
    await db.update(orgUpdateSettings).set({ autoUpdateConfirmedAt: new Date() }).where(eq(orgUpdateSettings.organizationId, c.org));
    assert.ok((await getAutoUpdate(c.org, owner)).firewallConfirmedAt, "granted after the last beat");
    await assert.rejects(() => enableAutoUpdate(c.org, owner), /already enabled/);

    // Off in the console: nothing is asked. And Off ends a pending second ask.
    const d = await setup("regrant-off", userId, state({ updateTofu: true }), recipients(0));
    orgs.push(d.org);
    const dAsked = await proposeAutoUpdateFromBeat(d.box);
    assert.ok(dAsked);
    await disableAutoUpdate(d.org, owner);
    assert.equal((await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, dAsked.changeId) }))?.status, "cancelled");
    assert.equal(await proposeAutoUpdateFromBeat(d.box, new Date(Date.now() + 60 * 60_000)), null);

    // A new organization still takes the default's path through the same beat call.
    const e = await setup("regrant-default", userId, state({ updateTofu: true }), recipients(0));
    orgs.push(e.org);
    await db.delete(orgUpdateSettings).where(eq(orgUpdateSettings.organizationId, e.org));
    await createDefaultUpdateSettings(e.org);
    const eAsked = await proposeAutoUpdateFromBeat(e.box);
    assert.ok(eAsked, "the default still asks");
    assert.equal((await settingsOf(e.org))?.autoUpdateDefault, true);

    console.log("A new firewall is asked for the automatic-update permission again, once, and the console shows what it reports");
  } finally {
    for (const org of orgs) await deleteThrowawayOrg(org);
    await db.delete(user).where(eq(user.id, userId));
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e instanceof Error ? e.stack : e);
    process.exit(1);
  },
);
