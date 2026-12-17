import assert from "node:assert/strict";
import { runBaseImageRebuild, type RebuildDependencies, type RebuildStep } from "./inngest/rebuild-base-image";
import { BASE_IMAGE_CANDIDATE_LABEL, BASE_IMAGE_PROMOTED_LABEL, ANSIBLE_COMMIT_LABEL } from "./base-image";
import { baseImageNoticeText } from "./base-image-automation.server";
import type { BaseImageSnapshot } from "./base-image.server";

const A = "a".repeat(40), B = "b".repeat(40);
function fixture() {
  const calls: string[] = [];
  let candidates: BaseImageSnapshot[] = [];
  let main = A, next = B, moved = false, held = false, promotedBefore = false;
  const step: RebuildStep = { run: async (_id, fn) => fn(), sleep: async () => { calls.push("sleep"); held = false; } };
  const deps = {
    claimBaseImageLease: async () => { calls.push("claim"); return !held; },
    renewBaseImageLease: async () => {}, releaseBaseImageLease: async () => {},
    wasBaseImageCommitPromoted: async () => promotedBefore,
    sweepStaleBuildServers: async () => [],
    prodAnsibleCommit: async (branch = "main") => branch === "next" ? next : main,
    listBaseImages: async () => candidates,
    commitOf: (image: BaseImageSnapshot) => image.labels[ANSIBLE_COMMIT_LABEL],
    startBaseImageBuild: async (opts: { ansibleBranch: string }) => { calls.push(`build:${opts.ansibleBranch}`); return 10; },
    baseImageBuildFinished: async () => { if (moved) main = B; return true; },
    snapshotBaseImageBuild: async () => 20,
    baseImageAvailable: async () => true,
    deleteBuildServer: async () => { calls.push("delete-server"); },
    recordBaseImageDuration: async () => {},
    promoteBaseImage: async (imageId: number, commit: string, durationSeconds: number) => {
      if (commit !== main) return null;
      calls.push("promote"); return { imageId, commit, durationSeconds, previousImageId: 1 };
    },
    notifyBaseImage: async (notice: { kind: string }) => { calls.push(`notice:${notice.kind}`); return true; },
    retireOldBaseImages: async () => [], pruneBaseImages: async () => [],
  } as unknown as RebuildDependencies;
  return { calls, deps, step,
    ready: (commit = A, labels = {}) => { candidates = [{ id: 20, status: "available", created: "2026-01-01", description: "", labels: { [BASE_IMAGE_CANDIDATE_LABEL]: "", [ANSIBLE_COMMIT_LABEL]: commit, ...labels } }]; },
    setMoved: () => { moved = true; }, setHeld: () => { held = true; }, setHistory: () => { promotedBefore = true; },
  };
}
async function main() {
  let f = fixture();
  let result = await runBaseImageRebuild(f.step, "next", { branch: "next", sha: B }, f.deps);
  assert.equal(result.built, true); assert.ok(f.calls.includes(`build:${B}`)); assert.ok(!f.calls.includes("promote")); assert.ok(f.calls.includes("notice:ready"));
  f = fixture(); f.ready(); f.setHeld();
  result = await runBaseImageRebuild(f.step, "ready-main", { branch: "main", sha: A }, f.deps);
  assert.equal(result.built, false); assert.equal(result.promoted, true); assert.ok(!f.calls.includes("claim"), "ready main must bypass unrelated active build");
  f = fixture();
  result = await runBaseImageRebuild(f.step, "main", { branch: "main", sha: A }, f.deps);
  assert.equal(result.built, true); assert.equal(result.promoted, true); assert.ok(f.calls.includes("notice:promoted"));
  f = fixture(); f.setMoved();
  result = await runBaseImageRebuild(f.step, "moving-main", { branch: "main", sha: A }, f.deps);
  assert.equal(result.promoted, false); assert.ok(!f.calls.includes("notice:promoted")); assert.equal("catchUp" in result && result.catchUp, B);
  f = fixture(); f.ready(B);
  await runBaseImageRebuild(f.step, "next-only", { branch: "main", sha: A }, f.deps);
  assert.ok(f.calls.includes(`build:${A}`), "next-only candidate cannot satisfy main");
  f = fixture(); f.setHeld();
  await runBaseImageRebuild(f.step, "queued", { branch: "next", sha: B }, f.deps);
  assert.equal(f.calls.filter((s) => s === "claim").length, 2);
  f = fixture(); f.ready(A, { [BASE_IMAGE_PROMOTED_LABEL]: "123" });
  result = await runBaseImageRebuild(f.step, "rollback", { branch: "main", sha: A }, f.deps);
  assert.equal(result.built, false); assert.ok(!f.calls.includes("promote"));
  f = fixture(); f.setHistory();
  result = await runBaseImageRebuild(f.step, "rollback-after-prune", undefined, f.deps);
  assert.equal(result.built, false); assert.ok(!f.calls.includes("promote"));
  result = await runBaseImageRebuild(f.step, "force", { branch: "main", sha: A, force: true }, f.deps);
  assert.equal(result.built, true); assert.equal(result.promoted, true);
  f = fixture();
  result = await runBaseImageRebuild(f.step, "old-next", { branch: "next", sha: A }, f.deps);
  assert.equal(result.built, false); assert.ok(!f.calls.some((s) => s.startsWith("build:")));
  f = fixture(); f.deps.baseImageBuildFinished = async () => false;
  await assert.rejects(() => runBaseImageRebuild(f.step, "timeout", { branch: "main", sha: A }, f.deps), /did not finish/);
  assert.ok(!f.calls.includes("promote"));
  const notice = baseImageNoticeText({ kind: "promoted", imageId: 22, previousImageId: 11, commit: A, durationSeconds: 1250 }, "Improve browser boot");
  assert.match(notice.body, /Improve browser boot/); assert.match(notice.subject, /aaaaaaaaaaaa/); assert.match(notice.body, /20m 50s/); assert.match(notice.body, /hcloud image remove-label 22 controlclaw-base/); assert.match(notice.body, /Image 11 becomes live/);
  assert.match(baseImageNoticeText({ kind: "failed", commit: B, reason: "scrub failed" }).body, /scrub failed/);
  console.log("Base image orchestration: staging, reuse, fallback, moving tips, queued runs, durable rollback, force and emails passed");
}
void main();
