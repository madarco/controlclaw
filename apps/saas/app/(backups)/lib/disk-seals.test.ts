import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DiskResealReport, PastRecoveryKey } from "@/lib/db/schema/backups";
import { diskSealReasonText, diskSealsView, newlyMoved, pastKeyEntry } from "./disk-seals";

const NOW = "sha256:aaaaaaaaaaaaaaaa";
const OLD = "sha256:bbbbbbbbbbbbbbbb";
const OLDER = "sha256:cccccccccccccccc";
const history: PastRecoveryKey[] = [
  { publicKey: "older", fingerprint: "fp-older", tag: OLDER, setAt: null, replacedAt: "2026-09-01T00:00:00.000Z" },
  { publicKey: "old", fingerprint: "fp-old", tag: OLD, setAt: "2026-09-01T00:00:00.000Z", replacedAt: "2026-10-03T00:00:00.000Z" },
];
const boxes = [
  { id: "fw", name: "firewall", role: "mitm", sealedTo: NOW },
  { id: "a1", name: "Ada", role: "openclaw", sealedTo: NOW },
  { id: "a2", name: "Bo", role: "openclaw", sealedTo: OLD },
  { id: "a3", name: "Cy", role: "openclaw", sealedTo: null },
];
const report = (over: Partial<DiskResealReport> = {}): DiskResealReport => ({
  confirmed: true, target: NOW, fingerprint: "fp-now", self: { state: "done" }, seenAt: "2026-10-13T00:00:00.000Z",
  agents: [{ vmId: "a1", state: "done", at: 1 }, { vmId: "a2", state: "off", at: 1 }, { vmId: "a3", state: "failed", message: "Could not seal.", at: 1 }],
  ...over,
});
const view = (over: Partial<Parameters<typeof diskSealsView>[0]> = {}) =>
  diskSealsView({ boxes, currentTag: NOW, tofu: false, history, report: report(), firewallVmId: "fw", ...over });

describe("diskSealsView", () => {
  it("counts boxes by what their own blob names, and lists the rest with the firewall's reason", () => {
    const v = view()!;
    assert.equal(v.total, 4);
    assert.equal(v.current, 2);
    assert.equal(v.notMoved, false);
    assert.deepEqual(v.behind.map((b) => [b.name, b.reason, b.sealedTo, b.key?.fingerprint ?? null, b.message]), [
      ["Bo", "off", OLD, "fp-old", null],
      ["Cy", "failed", null, null, "Could not seal."],
    ]);
  });

  it("names the boxes that are not running now", () => {
    const v = view({ boxes: [{ ...boxes[0], running: true }, { ...boxes[1], running: false }, { ...boxes[2], running: false }, boxes[3]] })!;
    assert.deepEqual(v.offNow, ["Ada", "Bo"]);
    assert.deepEqual(view()!.offNow, []);
  });

  it("says nothing without a key on record or without boxes", () => {
    assert.equal(view({ currentTag: null }), null);
    assert.equal(view({ boxes: [] }), null);
  });

  it("a box the firewall calls done is still behind until its own blob says so", () => {
    const v = view({ report: report({ agents: [{ vmId: "a2", state: "done", moved: true, at: 1 }] }) })!;
    assert.equal(v.behind.find((b) => b.vmId === "a2")?.reason, "waiting");
    assert.equal(v.current, 2);
  });

  it("a report for another key gives no reasons", () => {
    const v = view({ report: report({ target: OLD }) })!;
    assert.deepEqual(v.behind.map((b) => b.reason), ["waiting", "waiting"]);
  });

  it("a key saved without a code: every box behind is not moved, by the firewall's word or the console's own before it", () => {
    const told = view({ report: report({ confirmed: false, target: null, self: null, agents: [] }) })!;
    assert.equal(told.notMoved, true);
    assert.deepEqual(told.behind.map((b) => b.reason), ["unconfirmed", "unconfirmed"]);
    const before = view({ report: null, tofu: true })!;
    assert.equal(before.notMoved, true);
    // The firewall's word wins over an older flag on the console's row.
    assert.equal(view({ tofu: true })!.notMoved, false);
  });

  it("a firewall that has never reported on sealing needs an update, and that is the reason for every box", () => {
    const v = view({ report: null })!;
    assert.deepEqual(v.behind.map((b) => b.reason), ["firewall", "firewall"]);
    assert.ok(diskSealReasonText(v.behind[0]).includes("firewall needs an update"));
  });

  it("not moved is only said when a box is behind", () => {
    const v = view({ boxes: boxes.slice(0, 2), report: null, tofu: true })!;
    assert.equal(v.notMoved, false);
    assert.equal(v.current, 2);
  });

  it("the firewall comes first, and its state is the report's own", () => {
    const v = view({ boxes: [{ id: "a2", name: "Bo", role: "openclaw", sealedTo: OLD }, { id: "fw", name: "firewall", role: "mitm", sealedTo: OLD }], report: report({ self: { state: "locked" } }) })!;
    assert.deepEqual(v.behind.map((b) => [b.role, b.reason]), [["firewall", "locked"], ["agent", "off"]]);
  });

  it("the newest replaced key with that tag is the one named", () => {
    const twice = [...history, { publicKey: "old", fingerprint: "fp-old-again", tag: OLD, setAt: null, replacedAt: "2026-10-10T00:00:00.000Z" }];
    assert.deepEqual(view({ history: twice })!.behind[0].key, { fingerprint: "fp-old-again", replacedAt: "2026-10-10T00:00:00.000Z" });
  });
});

describe("diskSealReasonText", () => {
  it("has a sentence for each reason, and the box's own for a failure", () => {
    assert.equal(diskSealReasonText({ reason: "failed", message: "Could not seal.", role: "agent" }), "Could not be sealed: Could not seal. Your firewall tries again every few minutes.");
    assert.equal(diskSealReasonText({ reason: "failed", message: null, role: "agent" }), "Could not be sealed. Your firewall tries again every few minutes.");
    for (const reason of ["off", "locked", "update", "unconfirmed", "firewall", "waiting"] as const) assert.ok(diskSealReasonText({ reason, message: null, role: "agent" }).length > 10);
    assert.ok(diskSealReasonText({ reason: "update", message: null, role: "firewall" }).includes("Update the firewall"));
  });
});

describe("pastKeyEntry", () => {
  const now = new Date("2026-10-13T10:00:00.000Z");
  it("records the key that was replaced", () => {
    assert.deepEqual(pastKeyEntry({ publicKey: "old", fingerprint: "fp-old", setAt: new Date("2026-09-01T00:00:00.000Z") }, { publicKey: "new" }, OLD, now), {
      publicKey: "old", fingerprint: "fp-old", tag: OLD, setAt: "2026-09-01T00:00:00.000Z", replacedAt: "2026-10-13T10:00:00.000Z",
    });
  });
  it("records nothing for a first key, the same key confirmed again, or a key with no tag", () => {
    assert.equal(pastKeyEntry({ publicKey: null, fingerprint: null, setAt: null }, { publicKey: "new" }, null, now), null);
    assert.equal(pastKeyEntry({ publicKey: "same", fingerprint: "fp", setAt: null }, { publicKey: "same" }, OLD, now), null);
    assert.equal(pastKeyEntry({ publicKey: "old", fingerprint: "fp", setAt: null }, { publicKey: "new" }, null, now), null);
  });
});

describe("newlyMoved", () => {
  const now = (over: Partial<DiskResealReport> = {}) => report({ self: { state: "done", moved: true }, agents: [{ vmId: "a1", state: "done", moved: true, at: 1 }, { vmId: "a2", state: "off", at: 1 }, { vmId: "a3", state: "done", at: 1 }], ...over });
  it("names boxes sealed again since the last report, once", () => {
    assert.deepEqual(newlyMoved(null, now(), "fw"), ["fw", "a1"]);
    assert.deepEqual(newlyMoved(now(), now(), "fw"), []);
    assert.deepEqual(newlyMoved(now({ agents: [{ vmId: "a1", state: "off", at: 1 }] }), now(), "fw"), ["a1"]);
  });
  it("a box that was already on the key is not an event, and a new key starts again", () => {
    assert.ok(!newlyMoved(null, now(), "fw").includes("a3"));
    assert.deepEqual(newlyMoved(now({ target: OLD }), now(), "fw"), ["fw", "a1"]);
  });
  it("says nothing for a key with no code", () => {
    assert.deepEqual(newlyMoved(null, now({ confirmed: false, target: null }), "fw"), []);
  });
});
