import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { agentUpdateChange } from "@/lib/db/schema/agent-updates";
import { updateBatch, updateBatchItem } from "@/lib/db/schema/update-all";
import {
  getAutoUpdate,
  enableAutoUpdate,
  disableAutoUpdate,
  setAutoUpdateWindow,
  onAutoUpdateCommandResult,
} from "./auto-update.server";
import { runScheduledAutoUpdate } from "./auto-update-schedule.server";
import { openChange } from "@/app/(agents)/lib/agent-update.server";
import {
  firewallSettled,
  newSettleProgress,
  runUpdateBatch,
} from "./update-all.server";
const owner = { userId: "test", memberRole: "owner" };
async function main() {
  const org = await createThrowawayOrg("auto-updates"),
    id = cuid();
  try {
    await db.insert(vm).values({
      id,
      organizationId: org,
      name: "auto-fw",
      provider: "hetzner",
      status: "running",
      role: "mitm",
      secured: true,
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
      lastSeenAt: new Date(),
      diskState: "none",
      updateState: {
        supported: true,
        updateAll: true,
        autoUpdate: true,
        progress: null,
        at: new Date().toISOString(),
      },
    });
    const box = { id, organizationId: org };
    assert.equal((await getAutoUpdate(org, owner)).autoUpdate, false);
    await assert.rejects(() =>
      enableAutoUpdate(org, { ...owner, memberRole: "member" }),
    );
    await setAutoUpdateWindow(org, owner, {
      windowStartHour: 3,
      windowHours: 3,
      timezone: "Europe/Rome",
    });
    const attempts = await Promise.allSettled([
      enableAutoUpdate(org, owner),
      enableAutoUpdate(org, owner),
    ]);
    assert.equal(
      attempts.filter((r) => r.status === "fulfilled").length,
      1,
      "concurrent requests create one proposal",
    );
    const accepted = attempts.find((r) => r.status === "fulfilled");
    assert.ok(accepted?.status === "fulfilled");
    const { changeId } = accepted.value;
    assert.equal(
      await openChange(id, new Date()),
      null,
      "opt-in is not a software update",
    );
    await onAutoUpdateCommandResult(box, {
      action: "auto-update.propose",
      payload: { changeId },
      result: {
        status: "awaiting_code",
        data: {
          sentVia: "telegram:owner",
          attemptsLeft: 3,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      },
    });
    await onAutoUpdateCommandResult(
      { ...box, organizationId: "another-org" },
      {
        action: "auto-update.confirm",
        payload: { changeId },
        result: {
          status: "applied",
          data: { confirmedAt: new Date().toISOString() },
        },
      },
    );
    assert.equal((await getAutoUpdate(org, owner)).autoUpdate, false);
    await onAutoUpdateCommandResult(box, {
      action: "auto-update.confirm",
      payload: { changeId },
      result: {
        status: "applied",
        data: { confirmedAt: new Date().toISOString() },
      },
    });
    assert.equal((await getAutoUpdate(org, owner)).autoUpdate, true);
    assert.equal(
      (
        await db.query.agentUpdateChange.findFirst({
          where: eq(agentUpdateChange.id, changeId),
        })
      )?.status,
      "applied",
    );
    await disableAutoUpdate(org, owner);
    assert.equal((await getAutoUpdate(org, owner)).autoUpdate, false);
    const pending = await enableAutoUpdate(org, owner);
    await disableAutoUpdate(org, owner);
    await onAutoUpdateCommandResult(box, {
      action: "auto-update.confirm",
      payload: { changeId: pending.changeId },
      result: {
        status: "applied",
        data: { confirmedAt: new Date().toISOString() },
      },
    });
    assert.equal(
      (await getAutoUpdate(org, owner)).autoUpdate,
      false,
      "late confirmation cannot undo disable",
    );
    assert.deepEqual(await runScheduledAutoUpdate(org, new Date()), {
      skipped: true,
    });
    const batchId = cuid(),
      itemId = cuid();
    await db.insert(updateBatch).values({
      id: batchId,
      organizationId: org,
      summary: "Auto",
      kind: "auto",
      status: "running",
      windowEndsAt: new Date(Date.now() - 1),
    });
    await db.insert(updateBatchItem).values({
      id: itemId,
      batchId,
      vmId: id,
      role: "mitm",
      name: "Firewall",
      state: "queued",
    });
    await runUpdateBatch(
      batchId,
      async (_name, fn) => fn(),
      async () => {},
    );
    assert.equal(
      (
        await db.query.updateBatchItem.findFirst({
          where: eq(updateBatchItem.id, itemId),
        })
      )?.state,
      "skipped",
    );
    const start = new Date(Date.now() - 60_000),
      done = new Date(Date.now() - 30_000),
      boot = new Date(Date.now() - 10_000);
    const seen = newSettleProgress();
    seen.sawRunning = true;
    await db
      .update(vm)
      .set({
        lastSeenAt: new Date(),
        software: {
          agent: null,
          release: null,
          openclaw: null,
          bootedAt: start.toISOString(),
        },
        updateState: {
          supported: true,
          progress: {
            phase: "done",
            detail: null,
            ref: null,
            at: done.toISOString(),
            reboot: true,
          },
          at: new Date().toISOString(),
        },
      })
      .where(eq(vm.id, id));
    assert.equal(
      (await firewallSettled(org, start, seen)).done,
      false,
      "done before reboot does not release agents",
    );
    await db
      .update(vm)
      .set({
        software: {
          agent: null,
          release: null,
          openclaw: null,
          bootedAt: boot.toISOString(),
        },
      })
      .where(eq(vm.id, id));
    assert.equal((await firewallSettled(org, start, seen)).ok, true);
    console.log(
      "Automatic update consent, scope, disable, cutoff and reboot gates passed",
    );
  } finally {
    await deleteThrowawayOrg(org);
  }
}
main().then(
  () => process.exit(0),
  (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
