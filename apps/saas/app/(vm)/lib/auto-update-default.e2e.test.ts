import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, user } from "@/lib/db/schema/auth";
import { firewallCommand, vm, type VmCodeRecipients, type VmUpdateState } from "@/lib/db/schema/vm";
import { orgUpdateSettings } from "@/lib/db/schema/auto-updates";
import { agentUpdateChange } from "@/lib/db/schema/agent-updates";
import { createDefaultUpdateSettings } from "./auto-update-default";
import { disableAutoUpdate, enableAutoUpdate, getAutoUpdate, onAutoUpdateCommandResult, proposeDefaultAutoUpdate, setAutoUpdateWindow } from "./auto-update.server";

/**
 * Automatic updates on by default for new organizations (docs/features/auto-updates.md#on-by-default):
 * with nobody to get codes, a firewall that advertises `update_tofu` turns them on at once (first use);
 * otherwise the default only starts the firewall's code request when somebody can receive it, until
 * one code is out. It never reaches an organization created before it, and Off ends it.
 */

const supports = (confirmedAt: string | null = null): VmUpdateState => ({
  supported: true,
  updateAll: true,
  autoUpdate: true,
  autoUpdateConfirmedAt: confirmedAt,
  progress: null,
  at: new Date().toISOString(),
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

async function setup(prefix: string, userId: string) {
  const org = await createThrowawayOrg(prefix);
  await db.insert(member).values({ id: cuid(), organizationId: org, userId, role: "owner" });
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
    updateState: supports(),
  });
  return { org, box: { id, organizationId: org, status: "running" as const, updateState: supports(), codeRecipients: recipients(1) } };
}

const settingsOf = (org: string) => db.query.orgUpdateSettings.findFirst({ where: eq(orgUpdateSettings.organizationId, org) });
const proposals = (org: string) =>
  db.query.firewallCommand.findMany({ where: and(eq(firewallCommand.organizationId, org), eq(firewallCommand.action, "auto-update.propose")) });

async function main() {
  const userId = `test-user-autodefault-${cuid().slice(0, 8)}`;
  await db.insert(user).values({ id: userId, name: "Auto default owner", email: `${userId}@test.example.com` });
  const orgs: string[] = [];
  try {
    const owner = { userId, memberRole: "owner" };

    // A new organization: the default is recorded, updates are still off.
    const a = await setup("autodefault-new", userId);
    orgs.push(a.org);
    await createDefaultUpdateSettings(a.org);
    await createDefaultUpdateSettings(a.org); // the hook may run twice; the row is made once
    let view = await getAutoUpdate(a.org, owner);
    assert.equal(view.autoUpdate, false, "the default does not turn updates on by itself");
    assert.equal(view.autoUpdateDefault, true);

    // Nothing is asked while nobody can receive a code, the firewall is not running, too old, or
    // already holds a grant.
    assert.equal(await proposeDefaultAutoUpdate({ ...a.box, codeRecipients: recipients(0) }), null, "no recipient on an older firewall: it would refuse");
    assert.equal(await proposeDefaultAutoUpdate({ ...a.box, codeRecipients: null }), null, "a firewall that did not report recipients");
    assert.equal(await proposeDefaultAutoUpdate({ ...a.box, status: "creating" }), null, "firewall not running");
    assert.equal(await proposeDefaultAutoUpdate({ ...a.box, updateState: { ...supports(), autoUpdate: false } }), null, "firewall too old");
    assert.equal(await proposeDefaultAutoUpdate({ ...a.box, updateState: supports(new Date().toISOString()) }), null, "grant already held");
    assert.equal((await proposals(a.org)).length, 0);
    assert.equal((await settingsOf(a.org))?.autoUpdateDefault, true, "still waiting for a recipient");

    // A window written while the default waits keeps it.
    await setAutoUpdateWindow(a.org, owner, { windowStartHour: 3, windowHours: 3, timezone: "Europe/Rome" });
    assert.equal((await settingsOf(a.org))?.autoUpdateDefault, true, "the window does not end a default that still waits");

    // The first beat with a recipient asks the firewall for the code, in the owner's name.
    const asked = await proposeDefaultAutoUpdate(a.box);
    assert.ok(asked, "a recipient: the code request is sent");
    const change = await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, asked.changeId) });
    assert.equal(change?.purpose, "auto_enable");
    assert.equal(change?.requestedByUserId, userId);
    assert.equal(change?.vmId, a.box.id);
    const sent = await proposals(a.org);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.payload.changeId, asked.changeId);
    view = await getAutoUpdate(a.org, owner);
    assert.equal(view.autoUpdate, false, "still off until the code comes back");
    assert.equal(view.autoUpdateDefault, true, "kept until the firewall has sent the code");
    assert.equal(view.pending?.id, asked.changeId);

    // While the request is on its way, later beats ask nothing.
    assert.equal(await proposeDefaultAutoUpdate(a.box), null, "one request at a time");

    // The firewall refused it (it could not send a code yet): asked again, but not before 10 minutes.
    await onAutoUpdateCommandResult(
      { id: a.box.id, organizationId: a.org },
      { action: "auto-update.propose", payload: { changeId: asked.changeId }, result: { status: "error", message: "No channel" } },
    );
    assert.equal((await settingsOf(a.org))?.autoUpdateDefault, true, "a refused request does not use the default up");
    assert.equal(await proposeDefaultAutoUpdate(a.box, new Date(Date.now() + 5 * 60_000)), null, "spaced out");
    const again = await proposeDefaultAutoUpdate(a.box, new Date(Date.now() + 11 * 60_000));
    assert.ok(again, "asked again after 10 minutes");
    assert.equal((await proposals(a.org)).length, 2);

    // The code is sent: the default has had its one go, even if the code then expires unanswered.
    await onAutoUpdateCommandResult(
      { id: a.box.id, organizationId: a.org },
      {
        action: "auto-update.propose",
        payload: { changeId: again.changeId },
        result: { status: "awaiting_code", data: { sentVia: "telegram", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 } },
      },
    );
    view = await getAutoUpdate(a.org, owner);
    assert.equal(view.autoUpdateDefault, false, "the default is used up once the code is out");
    assert.equal(view.pending?.status, "awaiting_code");
    await db.update(agentUpdateChange).set({ status: "expired", error: "The code expired" }).where(eq(agentUpdateChange.id, again.changeId));
    assert.equal(await proposeDefaultAutoUpdate(a.box, new Date(Date.now() + 60 * 60_000)), null, "an expired code is not sent again by itself");
    assert.equal((await proposals(a.org)).length, 2);

    // First use: nobody gets codes, and the firewall turns updates on without one.
    const f = await setup("autodefault-tofu", userId);
    orgs.push(f.org);
    await createDefaultUpdateSettings(f.org);
    const tofuBox = { ...f.box, updateState: { ...supports(), updateTofu: true }, codeRecipients: recipients(0) };
    const fAsked = await proposeDefaultAutoUpdate(tofuBox);
    assert.ok(fAsked, "a firewall with first use is asked with nobody to get codes");
    const confirmedAt = new Date().toISOString();
    await onAutoUpdateCommandResult(
      { id: f.box.id, organizationId: f.org },
      { action: "auto-update.propose", payload: { changeId: fAsked.changeId }, result: { status: "applied", data: { confirmedAt, tofu: true } } },
    );
    const tofu = await settingsOf(f.org);
    assert.equal(tofu?.autoUpdate, true, "on with no click and no code");
    assert.equal(tofu?.autoUpdateConfirmedAt?.toISOString(), confirmedAt);
    assert.equal(tofu?.autoUpdateDefault, true, "kept, so the Overview still adopts the owner's time zone");
    const fChange = await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, fAsked.changeId) });
    assert.equal(fChange?.status, "applied");
    assert.equal(fChange?.tofu, true);
    assert.equal(await proposeDefaultAutoUpdate({ ...tofuBox, updateState: { ...tofuBox.updateState, autoUpdateConfirmedAt: confirmedAt } }), null, "nothing asked once on");
    // The Overview writes the owner's zone once; that write ends the leftover default.
    await setAutoUpdateWindow(f.org, owner, { windowStartHour: 3, windowHours: 3, timezone: "Europe/Rome" });
    const zoned = await settingsOf(f.org);
    assert.equal(zoned?.timezone, "Europe/Rome");
    assert.equal(zoned?.autoUpdateDefault, false, "adopted once; a zone set later by hand is not replaced");
    assert.equal(zoned?.autoUpdate, true);
    // A propose answered `applied` without `tofu` is not trusted as on.
    const g = await setup("autodefault-applied-propose", userId);
    orgs.push(g.org);
    await createDefaultUpdateSettings(g.org);
    const gAsked = await proposeDefaultAutoUpdate({ ...g.box, updateState: { ...supports(), updateTofu: true } });
    assert.ok(gAsked);
    await onAutoUpdateCommandResult(
      { id: g.box.id, organizationId: g.org },
      { action: "auto-update.propose", payload: { changeId: gAsked.changeId }, result: { status: "applied", data: { confirmedAt } } },
    );
    assert.equal((await settingsOf(g.org))?.autoUpdate, false);

    // The code is entered: updates are on, and the default is gone.
    const e = await setup("autodefault-applied", userId);
    orgs.push(e.org);
    await createDefaultUpdateSettings(e.org);
    const eAsked = await proposeDefaultAutoUpdate(e.box);
    assert.ok(eAsked);
    await onAutoUpdateCommandResult(
      { id: e.box.id, organizationId: e.org },
      { action: "auto-update.confirm", payload: { changeId: eAsked.changeId }, result: { status: "applied", data: { confirmedAt: new Date().toISOString() } } },
    );
    const applied = await settingsOf(e.org);
    assert.equal(applied?.autoUpdate, true, "the code turns them on");
    assert.equal(applied?.autoUpdateDefault, false);

    // An organization created before the default has no row: nothing changes for it.
    const b = await setup("autodefault-old", userId);
    orgs.push(b.org);
    assert.equal(await proposeDefaultAutoUpdate(b.box), null, "existing organizations are not flipped");
    assert.equal(await settingsOf(b.org), undefined);

    // Off before anybody could be asked: never asked.
    const c = await setup("autodefault-off", userId);
    orgs.push(c.org);
    await createDefaultUpdateSettings(c.org);
    await disableAutoUpdate(c.org, owner);
    assert.equal((await settingsOf(c.org))?.autoUpdateDefault, false, "Keep them off ends the default");
    assert.equal(await proposeDefaultAutoUpdate(c.box), null);

    // Turned on by hand first: that request ends the default, so no second code follows.
    const d = await setup("autodefault-manual", userId);
    orgs.push(d.org);
    await createDefaultUpdateSettings(d.org);
    const manual = await enableAutoUpdate(d.org, owner);
    assert.ok(manual.changeId);
    assert.equal((await settingsOf(d.org))?.autoUpdateDefault, false);
    assert.equal(await proposeDefaultAutoUpdate(d.box), null);
    assert.equal((await proposals(d.org)).length, 1);

    console.log("Automatic updates on by default: recorded, on at once on first use, else asked with a recipient until one code is out, Off ends it");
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
