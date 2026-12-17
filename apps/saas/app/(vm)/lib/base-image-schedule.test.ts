import assert from "node:assert/strict";
import { CHECK_LEASE_MS, requestDueBaseImageRebuild, type BaseImageScheduleDependencies } from "./base-image-schedule.server";

const A = "a".repeat(40);
const NOW = new Date("2026-11-08T10:17:00Z");

function fixture(opts: { held?: boolean; tip?: string | null; promoted?: boolean; sweepFails?: boolean } = {}) {
  const calls: string[] = [];
  const deps: BaseImageScheduleDependencies = {
    claimBaseImageLease: async (_owner, _now, ms) => {
      calls.push("claim");
      assert.equal(ms, CHECK_LEASE_MS);
      return !opts.held;
    },
    releaseBaseImageLease: async () => { calls.push("release"); },
    sweepStaleBuildServers: async () => {
      calls.push("sweep");
      if (opts.sweepFails) throw new Error("provider down");
      return [7];
    },
    prodAnsibleCommit: async () => (opts.tip === undefined ? A : opts.tip),
    wasBaseImageCommitPromoted: async () => !!opts.promoted,
    send: async (sha, id) => { calls.push(`send:${sha.slice(0, 1)}:${id}`); },
  };
  return { calls, deps };
}

async function main() {
  // A build holds the lease: nothing is swept and nothing is sent.
  let f = fixture({ held: true });
  assert.deepEqual(await requestDueBaseImageRebuild(NOW, f.deps), { requested: false, reason: "a build is running" });
  assert.deepEqual(f.calls, ["claim"]);

  // The tip is promoted: sweep under the lease, release it, send nothing.
  f = fixture({ promoted: true });
  assert.deepEqual(await requestDueBaseImageRebuild(NOW, f.deps), { requested: false, reason: "the tip is promoted", sweptServers: [7] });
  assert.deepEqual(f.calls, ["claim", "sweep", "release"]);

  // The tip cannot be read: nothing is sent.
  f = fixture({ tip: null });
  assert.equal((await requestDueBaseImageRebuild(NOW, f.deps)).requested, false);
  assert.ok(!f.calls.some((c) => c.startsWith("send")));

  // Due: the lease is released before the event goes, so the Inngest run can take it; the id names
  // the tip and the hour, so a duplicated tick sends one event and the next hour sends another.
  f = fixture();
  assert.deepEqual(await requestDueBaseImageRebuild(NOW, f.deps), { requested: true, commit: A, sweptServers: [7] });
  assert.deepEqual(f.calls, ["claim", "sweep", "release", `send:a:base-image-hourly-${A}-2026-11-08T10`]);

  // A failed sweep still lets the lease go, and the run fails.
  f = fixture({ sweepFails: true });
  await assert.rejects(() => requestDueBaseImageRebuild(NOW, f.deps), /provider down/);
  assert.deepEqual(f.calls, ["claim", "sweep", "release"]);
}

main().then(() => console.log("base-image-schedule: ok"));
