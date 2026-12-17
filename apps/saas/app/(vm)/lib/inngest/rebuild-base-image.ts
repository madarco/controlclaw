import { baseImageRebuildRequested, readyPoolReconcileRequested } from "@/lib/inngest/client";
import { defineJob } from "@/lib/jobs";
import * as images from "../base-image.server";
import * as automation from "../base-image-automation.server";
import { BASE_IMAGE_CANDIDATE_LABEL, baseImageDuration, BASE_IMAGE_LABEL, BASE_IMAGE_PROMOTED_LABEL } from "../base-image";

const defaults = { ...images, ...automation };
export type RebuildDependencies = typeof defaults;
export interface RebuildStep {
  run<T>(id: string, fn: () => Promise<T>): Promise<T>;
  sleep(id: string, duration: "1m" | "30s"): Promise<unknown>;
}
export interface RebuildRequest { branch: "main" | "next"; sha: string; force?: boolean }

/** Export the orchestration so tests exercise the same decisions and steps as Inngest. */
export async function runBaseImageRebuild(step: RebuildStep, owner: string, request?: RebuildRequest, deps = defaults) {
  // Promotion is short and does not consume the build lease: a ready main image must not wait
  // behind an unrelated next build. Function step concurrency still serializes label mutations.
  if (request?.branch !== "next" && !request?.force) {
    const ready = await step.run("promote-ready-candidate", async () => {
      const tip = await deps.prodAnsibleCommit();
      if (!tip || await deps.wasBaseImageCommitPromoted(tip)) return null;
      const candidate = (await deps.listBaseImages(BASE_IMAGE_CANDIDATE_LABEL))
        .find((i) => i.status === "available" && deps.commitOf(i) === tip && !(BASE_IMAGE_PROMOTED_LABEL in i.labels) && !(BASE_IMAGE_LABEL in i.labels));
      if (!candidate) return null;
      const promoted = await deps.promoteBaseImage(candidate.id, tip, baseImageDuration(candidate));
      if (!promoted) return null;
      await deps.notifyBaseImage({ kind: "promoted", ...promoted });
      await deps.retireOldBaseImages();
      await deps.pruneBaseImages(BASE_IMAGE_CANDIDATE_LABEL);
      return promoted;
    });
    if (ready) return { built: false, imageId: ready.imageId, commit: ready.commit, promoted: true };
  }
  // Concurrency limits executing steps, not sleeping runs. Hold a DB lease across all sleeps.
  let acquired = false;
  for (let i = 0; !acquired; i++) {
    acquired = await step.run(`claim-${i}`, () => deps.claimBaseImageLease(owner));
    if (!acquired) await step.sleep(`queue-${i}`, "1m");
  }
  const run = <T>(id: string, fn: () => Promise<T>) => step.run(id, async () => {
    await deps.renewBaseImageLease(owner);
    return fn();
  });
  await run("sweep", () => deps.sweepStaleBuildServers());
  const decision = await run("check-commit", async () => {
    const branch = request?.branch ?? "main";
    const tip = await deps.prodAnsibleCommit(branch);
    if (!tip) return { skip: "could not read the Ansible tip" };
    // Old next deliveries never start work after that staging branch has moved on.
    if (branch === "next" && request && request.sha !== tip) return { skip: "next has moved" };
    if (!request?.force && await deps.wasBaseImageCommitPromoted(tip)) return { skip: "commit was already promoted; preserving any operator rollback" };
    const candidates = await deps.listBaseImages(BASE_IMAGE_CANDIDATE_LABEL);
    const matching = candidates.filter((i) => i.status === "available" && deps.commitOf(i) === tip);
    if (!request?.force && matching.some((i) => BASE_IMAGE_PROMOTED_LABEL in i.labels || BASE_IMAGE_LABEL in i.labels)) {
      return { skip: "already promoted, or rolled back by an operator" };
    }
    const candidate = request?.force ? undefined : matching[0];
    await deps.renewBaseImageLease(owner, { commit: tip });
    return { commit: tip, branch, imageId: candidate?.id, durationSeconds: candidate ? baseImageDuration(candidate) : 0 };
  });
  if ("skip" in decision) {
    await run("release-skipped", () => deps.releaseBaseImageLease(owner));
    return { built: false, reason: decision.skip };
  }

  let imageId = decision.imageId;
  let durationSeconds = decision.durationSeconds;
  const built = imageId === undefined;
  if (!imageId) {
    const started = await run("start-build", async () => {
      const startedAt = Date.now();
      const serverId = await deps.startBaseImageBuild({ ansibleBranch: decision.commit });
      await deps.renewBaseImageLease(owner, { serverId });
      return { startedAt, serverId };
    });
    let finished = false;
    for (let i = 0; i < Math.ceil(images.BUILD_TIMEOUT_MS / 60_000) && !finished; i++) {
      await step.sleep(`wait-${i}`, "1m");
      finished = await run(`poll-${i}`, () => deps.baseImageBuildFinished(started.serverId));
    }
    if (!finished) throw new Error(`build ${started.serverId} did not finish within 45 minutes; provisioning, verification or scrub failed`);
    imageId = await run("snapshot", () => deps.snapshotBaseImageBuild(started.serverId, decision.commit, Date.now, started.startedAt));
    let available = false;
    for (let i = 0; i < 30 && !available; i++) {
      await step.sleep(`image-wait-${i}`, "30s");
      available = await run(`image-poll-${i}`, () => deps.baseImageAvailable(imageId!));
    }
    await run("delete-build-server", () => deps.deleteBuildServer(started.serverId));
    if (!available) throw new Error(`snapshot ${imageId} did not become available within 15 minutes`);
    durationSeconds = await run("record-duration", async () => {
      const seconds = Math.round((Date.now() - started.startedAt) / 1000);
      await deps.recordBaseImageDuration(imageId!, seconds);
      return seconds;
    });
  }
  // Provider maintenance or mail failures after this point are not failed image builds.
  await run("mark-build-complete", () => deps.renewBaseImageLease(owner, { commit: null, serverId: null }));
  // A next run never promotes, even if main caught up while its build was running.
  const promoted = decision.branch === "main"
    ? await run("promote", () => deps.promoteBaseImage(imageId!, decision.commit, durationSeconds)) : null;
  if (promoted) {
    await run("notify-promotion", () => deps.notifyBaseImage({ kind: "promoted", ...promoted }));
    await run("retire-old-live-images", () => deps.retireOldBaseImages());
  } else if (decision.branch === "next") {
    await run("notify-ready", async () => {
      // A main push may have promoted this snapshot while this next run was between steps.
      if (await deps.wasBaseImageCommitPromoted(decision.commit)) return false;
      return deps.notifyBaseImage({ kind: "ready", imageId: imageId!, commit: decision.commit, durationSeconds });
    });
  }
  const pruned = await run("prune", () => deps.pruneBaseImages(BASE_IMAGE_CANDIDATE_LABEL));
  const mainTip = await run("catch-up-tip", () => deps.prodAnsibleCommit());
  await run("release", () => deps.releaseBaseImageLease(owner));
  return { built, imageId, commit: decision.commit, promoted: !!promoted, pruned, catchUp: mainTip && (mainTip !== decision.commit || decision.branch === "next") ? mainTip : null };
}

/** Also covers exceptions from start/snapshot/provider calls, not only explicit timeouts. */
export async function failBaseImageRebuild(owner: string, reason: string) {
  const lease = await automation.readBaseImageLease(owner);
  if (!lease) return;
  if (lease.serverId) await images.deleteBuildServer(lease.serverId);
  if (lease.commit) await automation.notifyBaseImage({ kind: "failed", commit: lease.commit, reason });
  await automation.releaseBaseImageLease(owner);
}

export const rebuildBaseImage = defineJob(
  {
    id: "rebuild-base-image",
    name: "Build and promote the production Ansible base image",
    concurrency: { limit: 1 },
    retries: 0,
    // Event only. The hourly backstop is the `base-image-check` Vercel Cron job
    // (`base-image-schedule.server.ts`, docs/ops/cron.md), which sends this event only when the
    // production tip has no promoted image and no build holds the lease.
    onFailure: async ({ event, error, step }) => {
      const owner = event.data.run_id;
      await step.run("clean-up-and-alert", async () => {
        await failBaseImageRebuild(owner, error.message);
      });
    },
  },
  baseImageRebuildRequested,
  async ({ event, step, runId }) => {
    const request: RebuildRequest = event.data;
    const result = await runBaseImageRebuild(step as unknown as RebuildStep, runId, request);
    if ("promoted" in result && result.promoted) {
      await step.sendEvent("refresh-ready-pool", readyPoolReconcileRequested.create({}));
    }
    // Finish older work, then catch up without waiting for the hourly backstop or another delivery.
    if ("catchUp" in result && result.catchUp) {
      await step.sendEvent("request-catch-up", baseImageRebuildRequested.create({ branch: "main", sha: result.catchUp }));
    }
    return result;
  },
);
