import assert from "node:assert/strict";
import { test } from "node:test";
import { ORPCError } from "@orpc/server";
import { hardRebootBox, runHardRebootAgent, type HardRebootTarget } from "./hard-reboot.server";
import type { EmitInput } from "@/lib/events";

/** The agent Hard reboot RPC, with the database, Hetzner and the event log swapped out. */

const BOX: HardRebootTarget = { id: "vm-1", name: "marco-assistant", status: "running", hetznerServerId: 4242 };

function harness(box: HardRebootTarget | null = BOX, reboot: (id: number) => Promise<void> = async () => {}) {
  const rebooted: number[] = [];
  const events: EmitInput[] = [];
  const loads: { vmId: string; organizationId: string }[] = [];
  return {
    rebooted,
    events,
    loads,
    deps: {
      load: async (vmId: string, organizationId: string) => {
        loads.push({ vmId, organizationId });
        return box;
      },
      reboot: async (id: number) => {
        rebooted.push(id);
        await reboot(id);
      },
      emit: async (e: EmitInput) => {
        events.push(e);
      },
    },
  };
}

async function rejectsWith(p: Promise<unknown>, code: string, message?: RegExp) {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof ORPCError, `expected an ORPCError, got ${String(err)}`);
    assert.equal(err.code, code);
    if (message) assert.match(err.message, message);
    return true;
  });
}

test("an owner reboots the agent's server and it is recorded in Activity", async () => {
  const h = harness();
  const res = await runHardRebootAgent("org-1", { userId: "u-1", memberRole: "owner" }, "vm-1", h.deps);
  assert.deepEqual(res, { ok: true });
  assert.deepEqual(h.loads, [{ vmId: "vm-1", organizationId: "org-1" }]);
  assert.deepEqual(h.rebooted, [4242]);
  assert.deepEqual(h.events, [
    { type: "vm.hard_reboot", organizationId: "org-1", actorUserId: "u-1", payload: { vmId: "vm-1", name: "marco-assistant" } },
  ]);
});

test("an admin may reboot too", async () => {
  const h = harness();
  await runHardRebootAgent("org-1", { userId: "u-2", memberRole: "admin" }, "vm-1", h.deps);
  assert.deepEqual(h.rebooted, [4242]);
});

test("a member, or a session with no role, is refused before anything is read", async () => {
  for (const memberRole of ["member", "", null, undefined]) {
    const h = harness();
    await rejectsWith(runHardRebootAgent("org-1", { userId: "u-3", memberRole }, "vm-1", h.deps), "FORBIDDEN");
    assert.equal(h.loads.length, 0);
    assert.equal(h.rebooted.length, 0);
    assert.equal(h.events.length, 0);
  }
});

test("an agent of another organization is not found", async () => {
  const h = harness(null);
  await rejectsWith(runHardRebootAgent("org-1", { userId: "u-1", memberRole: "owner" }, "vm-x", h.deps), "NOT_FOUND");
  assert.equal(h.rebooted.length, 0);
});

test("a box with no Hetzner server id is refused and nothing is recorded", async () => {
  const h = harness({ ...BOX, hetznerServerId: null });
  await rejectsWith(runHardRebootAgent("org-1", { userId: "u-1", memberRole: "owner" }, "vm-1", h.deps), "PRECONDITION_FAILED", /no server to reboot/);
  assert.equal(h.rebooted.length, 0);
  assert.equal(h.events.length, 0);
});

test("a box still being set up, being deleted, resized or powered off is refused", async () => {
  for (const status of ["creating", "initializing", "deleting", "resizing", "off"]) {
    const h = harness({ ...BOX, status });
    await rejectsWith(runHardRebootAgent("org-1", { userId: "u-1", memberRole: "owner" }, "vm-1", h.deps), "PRECONDITION_FAILED");
    assert.equal(h.rebooted.length, 0, status);
  }
});

test("a Hetzner failure becomes a generic message and is not recorded as done", async () => {
  const h = harness(BOX, async () => {
    throw new Error("Hetzner API error 500: token abc123 leaked in body");
  });
  await rejectsWith(runHardRebootAgent("org-1", { userId: "u-1", memberRole: "owner" }, "vm-1", h.deps), "BAD_GATEWAY", /^Hetzner didn’t take the reboot/);
  assert.equal(h.events.length, 0);
});

test("the shared helper reboots the box's own server id", async () => {
  const ids: number[] = [];
  await hardRebootBox({ ...BOX, status: "error", hetznerServerId: 99 }, { reboot: async (id) => void ids.push(id) });
  assert.deepEqual(ids, [99]);
});
