/**
 * `defineJob` registers the same jobs for both runners (docs/features/background-jobs.md). No database
 * is reached: the job modules only make a pool.
 */
import assert from "node:assert/strict";
import { inngestFunctions } from "@/lib/inngest";
import { adminInngestFunctions } from "@/lib/edition/admin.inngest";
import { billingInngestFunctions } from "@/lib/edition/billing.inngest";
import { jobDefinitions, jobsRunner } from "@/lib/jobs";
import { concurrencyOf, singletonOf } from "@/lib/jobs-local/expr";

const defs = jobDefinitions();
const inngestIds = inngestFunctions.map((f: { id: (prefix?: string) => string }) => f.id());
assert.deepEqual([...defs.keys()].sort(), [...inngestIds].sort(), "every Inngest function is a defined job, and nothing else is");
// 12 jobs in every build. The cloud adds billing's one and the admin's two (docs/plans/oss-fleet-seam.md);
// a build without app/(payments) and app/(admin) has neither.
const cloudOnly = billingInngestFunctions.length + adminInngestFunctions.length;
assert.ok(cloudOnly === 3 || cloudOnly === 0, `cloud-only jobs: ${cloudOnly}`);
assert.equal(defs.size, 12 + cloudOnly);

// Each definition keeps the options Inngest gets, and its keys work on an event of its own shape.
for (const def of defs.values()) {
  assert.match(def.event, /^[a-z-]+\/[a-z.-]+$/, def.id);
  const sample = { data: { organizationId: "o", batchId: "b", pairId: "p" } };
  assert.doesNotThrow(() => concurrencyOf(def.id, def.options.concurrency, sample), def.id);
  assert.doesNotThrow(() => singletonOf(def.id, def.options.singleton, sample), def.id);
}
assert.equal(typeof defs.get("rebuild-base-image")?.options.onFailure, "function");
assert.deepEqual(defs.get("update-org-boxes")?.options.concurrency, { key: "event.data.organizationId", limit: 1 });

// One queue per organization across the two finding jobs.
const q = (id: string) => concurrencyOf(id, defs.get(id)!.options.concurrency, { data: { organizationId: "org" } });
assert.deepEqual(q("ai-review-investigate-finding"), q("ai-review-answer-question"));
assert.notDeepEqual(q("update-org-boxes"), q("create-agent-batch"));

const saved = process.env.JOBS_RUNNER;
for (const [value, expected] of [[undefined, "inngest"], ["", "inngest"], ["inngest", "inngest"], ["local", "local"]] as const) {
  if (value === undefined) delete process.env.JOBS_RUNNER;
  else process.env.JOBS_RUNNER = value;
  assert.equal(jobsRunner(), expected);
}
// An unknown value is Inngest, as instrumentation.ts reads it, and is logged once.
process.env.JOBS_RUNNER = "vercel";
const errors: unknown[] = [];
const realError = console.error;
console.error = (...args: unknown[]) => void errors.push(args[0]);
assert.equal(jobsRunner(), "inngest");
assert.equal(jobsRunner(), "inngest");
console.error = realError;
assert.equal(errors.length, 1);
if (saved === undefined) delete process.env.JOBS_RUNNER;
else process.env.JOBS_RUNNER = saved;

console.log("jobs: ok");
process.exit(0);
