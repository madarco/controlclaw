import assert from "node:assert/strict";
import { eq, like } from "drizzle-orm";
import { db, pool } from "@/lib/db";
import { baseImageLease } from "@/lib/db/schema/base-image";
import { event } from "@/lib/db/schema/events";
import { claimBaseImageLease, renewBaseImageLease, releaseBaseImageLease, notifyBaseImage, wasBaseImageCommitPromoted } from "./base-image-automation.server";
import { runBaseImageRebuild, failBaseImageRebuild, type RebuildStep } from "./inngest/rebuild-base-image";
import { ANSIBLE_COMMIT_LABEL, BASE_IMAGE_CANDIDATE_LABEL, BASE_IMAGE_LABEL, BASE_IMAGE_PROMOTED_LABEL } from "./base-image";
import type { BaseImageSnapshot } from "./base-image.server";

if (process.env.SIMULATE_EMAIL !== "true") throw new Error("Test requires SIMULATE_EMAIL=true");
process.env.CONTROLCLAW_HCLOUD_TOKEN = "stub";
process.env.OPS_ALERT_EMAILS = "ops@test.example.com";
const A = "a".repeat(40), B = "b".repeat(40);
let mainTip = A, nextTip = B, builds = 0, imageSeq = 100, off = true, failCreate = false, failPrune = false;
let snapshots: BaseImageSnapshot[] = [];
const calls: string[] = [], emails: string[] = [];
const realFetch = globalThis.fetch, realLog = console.log;
console.log = (...args: unknown[]) => {
  if (String(args[0]).startsWith("[email] simulated")) emails.push(String(args[0])); else realLog(...args);
};
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input)); const method = init?.method ?? "GET";
  calls.push(`${method} ${url.pathname}`);
  if (url.hostname === "api.github.com") return response({ sha: url.pathname.endsWith("/next") ? nextTip : mainTip });
  if (url.pathname === "/v1/servers" && method === "GET") return response({ servers: [] });
  if (url.pathname === "/v1/servers" && method === "POST") {
    builds++; if (failCreate) return response({ error: { message: "capacity exhausted" } }, 500);
    const body = JSON.parse(String(init?.body));
    assert.ok(body.user_data.includes(`-C ${nextTip === mainTip ? mainTip : (body.user_data.includes(`-C ${B}`) ? B : A)} playbook.yml`));
    return response({ server: { id: 44 } });
  }
  if (url.pathname === "/v1/servers/44" && method === "GET") return response({ server: { id: 44, status: off ? "off" : "running" } });
  if (url.pathname === "/v1/servers/44" && method === "DELETE") return response({});
  if (url.pathname === "/v1/servers/44/actions/create_image") {
    const body = JSON.parse(String(init?.body));
    const image = { id: imageSeq++, created: new Date().toISOString(), description: "test", status: "available", labels: body.labels };
    snapshots.unshift(image); return response({ image });
  }
  if (url.pathname === "/v1/images") {
    const label = url.searchParams.get("label_selector")!;
    if (failPrune && label === BASE_IMAGE_CANDIDATE_LABEL) return response({ error: {} }, 500);
    return response({ images: snapshots.filter((i) => label in i.labels) });
  }
  const image = snapshots.find((i) => `/v1/images/${i.id}` === url.pathname);
  if (image) {
    if (method === "PUT") image.labels = JSON.parse(String(init?.body)).labels;
    if (method === "DELETE") { assert.ok(!(BASE_IMAGE_LABEL in image.labels)); snapshots = snapshots.filter((i) => i !== image); }
    return response({ image });
  }
  throw new Error(`Unexpected fetch ${method} ${url}`);
}) as typeof fetch;
const step: RebuildStep = { run: async (_id, fn) => fn(), sleep: async () => {} };
async function reset() {
  await db.delete(baseImageLease);
  await db.delete(event).where(like(event.id, "base-image:%"));
  snapshots = []; calls.length = 0; emails.length = 0; builds = 0;
  mainTip = A; nextTip = B; off = true; failCreate = false; failPrune = false;
}
async function main() {
  try {
    await reset();
    const claimed = await Promise.all([claimBaseImageLease("one"), claimBaseImageLease("two")]);
    assert.equal(claimed.filter(Boolean).length, 1, "concurrent invocations must share one build lease");
    const owner = claimed[0] ? "one" : "two";
    await assert.rejects(() => renewBaseImageLease("intruder"), /lease/);
    await releaseBaseImageLease("intruder");
    assert.equal(await claimBaseImageLease("three"), false);
    await db.update(baseImageLease).set({ expiresAt: new Date(0) }).where(eq(baseImageLease.owner, owner));
    assert.equal(await claimBaseImageLease("replacement"), true);
    await assert.rejects(() => renewBaseImageLease(owner), /lease/);
    await releaseBaseImageLease(owner);
    assert.equal(await claimBaseImageLease("four"), false);

    await reset();
    const staged = await runBaseImageRebuild(step, "stage", { branch: "next", sha: B });
    assert.equal(staged.built, true); assert.equal(staged.promoted, false); assert.equal(builds, 1);
    assert.ok(!snapshots.some((i) => BASE_IMAGE_LABEL in i.labels));
    assert.ok(emails[0]?.includes("ready"));
    mainTip = B;
    assert.equal(await claimBaseImageLease("unrelated-build"), true);
    const promoted = await runBaseImageRebuild(step, "ship", { branch: "main", sha: B });
    assert.equal(promoted.built, false); assert.equal(promoted.promoted, true); assert.equal(builds, 1);
    assert.ok(snapshots.some((i) => BASE_IMAGE_LABEL in i.labels));
    assert.ok(await wasBaseImageCommitPromoted(B));
    assert.ok(emails[1]?.includes("promoted"));
    await releaseBaseImageLease("unrelated-build");
    // Operator rollback, then removal of the old snapshot, must survive the next cron.
    delete snapshots[0].labels[BASE_IMAGE_LABEL];
    snapshots = [];
    const rolledBack = await runBaseImageRebuild(step, "rollback-cron");
    assert.equal(rolledBack.built, false); assert.equal(builds, 1);

    await reset();
    const fallback = await runBaseImageRebuild(step, "urgent", { branch: "main", sha: A });
    assert.equal(fallback.built, true); assert.equal(fallback.promoted, true);
    assert.equal(snapshots[0].labels[ANSIBLE_COMMIT_LABEL], A);
    assert.ok(BASE_IMAGE_PROMOTED_LABEL in snapshots[0].labels);

    await reset();
    const interleaved: RebuildStep = { ...step, run: async (id, fn) => {
      const value = await fn();
      if (id === "image-poll-0") {
        mainTip = B;
        const early = await runBaseImageRebuild(step, "early-main", { branch: "main", sha: B });
        assert.equal(early.promoted, true);
      }
      return value;
    } };
    await runBaseImageRebuild(interleaved, "still-finishing-next", { branch: "next", sha: B });
    assert.equal(emails.length, 1, "next must not email unpromoted after main already promoted it");
    assert.ok(emails[0].includes("promoted"));

    await reset(); off = false;
    await assert.rejects(() => runBaseImageRebuild(step, "failed-one", { branch: "main", sha: A }), /did not finish/);
    await failBaseImageRebuild("failed-one", "verification timed out");
    assert.ok(calls.includes("DELETE /v1/servers/44"));
    assert.equal(emails.length, 1); assert.ok(emails[0].includes("failed"));
    assert.equal(snapshots.length, 0);
    await assert.rejects(() => runBaseImageRebuild(step, "failed-two", { branch: "main", sha: A }), /did not finish/);
    await failBaseImageRebuild("failed-two", "verification timed out again");
    assert.equal(emails.length, 1, "hourly retries email only once for the commit");
    const failures = await db.select().from(event).where(eq(event.id, `base-image:failed:${A}`));
    assert.deepEqual(failures[0].payload, { kind: "failed", commit: A, reason: "verification timed out" });

    await reset(); failCreate = true;
    await assert.rejects(() => runBaseImageRebuild(step, "provider-failure", { branch: "main", sha: A }));
    await failBaseImageRebuild("provider-failure", "Hetzner capacity exhausted");
    assert.equal(emails.length, 1); assert.ok(emails[0].includes("failed"));

    await reset();
    const claims = await Promise.all(Array.from({ length: 8 }, () => notifyBaseImage({ kind: "failed", commit: A, reason: "same failure" })));
    assert.equal(claims.filter(Boolean).length, 1); assert.equal(emails.length, 1);

    await reset();
    const failingStep: RebuildStep = { ...step, run: async (id, fn) => {
      if (id === "prune") throw new Error("post-promotion maintenance failed");
      return fn();
    } };
    await assert.rejects(() => runBaseImageRebuild(failingStep, "maintenance", { branch: "main", sha: A }), /maintenance failed/);
    await failBaseImageRebuild("maintenance", "post-promotion maintenance failed");
    assert.ok(emails.every((email) => !email.includes("failed")), "maintenance failure is not a failed build");
    assert.equal(emails.length, 1); assert.ok(emails[0].includes("promoted"));
    console.log("Base image DB workflow, lease fencing, staging promotion, fallback, rollback and once-per-commit failure email passed");
  } finally {
    await reset(); globalThis.fetch = realFetch; console.log = realLog; await pool.end();
  }
}
void main().catch((error) => { console.error(error); process.exitCode = 1; });
