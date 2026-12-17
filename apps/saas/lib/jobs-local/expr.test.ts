/** The local runner's pure parts: durations, keys, backoff and cron schedules. No database. */
import assert from "node:assert/strict";
import { CRON_JOBS } from "@/app/(cron)/lib/jobs";
import { concurrencyOf, cronMatches, durationMs, evaluateKey, retryDelayMs, singletonOf } from "./expr";

assert.equal(durationMs("30s"), 30_000);
assert.equal(durationMs("1m"), 60_000);
assert.equal(durationMs("2h"), 7_200_000);
assert.equal(durationMs("1d"), 86_400_000);
assert.equal(durationMs("250ms"), 250);
assert.equal(durationMs(1500), 1500);
for (const bad of ["", "10", "1w", "-1s", "abc"]) assert.throws(() => durationMs(bad), bad);

const event = { data: { organizationId: "org-1", nested: { id: 7 } } };
assert.equal(evaluateKey("event.data.organizationId", event), "org-1");
assert.equal(evaluateKey('"ai-review-" + event.data.organizationId', event), "ai-review-org-1");
assert.equal(evaluateKey("'a' + event.data.nested.id + \"-b\"", event), "a7-b");
assert.equal(evaluateKey("event.data.missing", event), "");
for (const bad of ["event.id", "event.data.a + ", "\"open", "event.data.a - 1"]) assert.throws(() => evaluateKey(bad, event), bad);

// Per job by default; a wider scope shares the queue between jobs.
assert.deepEqual(concurrencyOf("a", { key: "event.data.organizationId", limit: 1 }, event), { key: "fn:a:org-1", limit: 1 });
assert.deepEqual(concurrencyOf("a", 1, event), { key: "fn:a:", limit: 1 });
assert.deepEqual(concurrencyOf("a", { limit: 1 }, event), { key: "fn:a:", limit: 1 });
const shared = { key: '"ai-review-" + event.data.organizationId', scope: "env", limit: 1 } as const;
assert.deepEqual(concurrencyOf("a", shared, event), concurrencyOf("b", shared, event));
assert.equal(concurrencyOf("a", undefined, event), null);
assert.equal(singletonOf("p", { key: "event.data.organizationId" }, event), "p:org-1");
assert.equal(singletonOf("p", undefined, event), null);

assert.equal(retryDelayMs(1, () => 0.5), 10_000);
assert.equal(retryDelayMs(2, () => 0.5), 20_000);
assert.equal(retryDelayMs(30, () => 0.5), 600_000);

const at = (iso: string) => new Date(iso);
assert.ok(cronMatches("*/2 * * * *", at("2026-12-02T10:04:00Z")));
assert.ok(!cronMatches("*/2 * * * *", at("2026-12-02T10:05:00Z")));
assert.ok(cronMatches("5,20,35,50 * * * *", at("2026-12-02T10:35:00Z")));
assert.ok(!cronMatches("5,20,35,50 * * * *", at("2026-12-02T10:36:00Z")));
assert.ok(cronMatches("15 3 * * *", at("2026-12-02T03:15:00Z")));
assert.ok(!cronMatches("15 3 * * *", at("2026-12-02T04:15:00Z")));
assert.ok(cronMatches("0-30/10 1-5 * * *", at("2026-12-02T02:20:00Z")));
assert.ok(!cronMatches("0-30/10 1-5 * * *", at("2026-12-02T02:40:00Z")));
assert.ok(cronMatches("10/20 * * * *", at("2026-12-02T02:50:00Z")));
// Both day fields restricted: either matches, as in cron. 2026-12-02 is a Wednesday (3).
assert.ok(cronMatches("0 0 1 * 3", at("2026-12-02T00:00:00Z")));
assert.ok(!cronMatches("0 0 1 * 1", at("2026-12-02T00:00:00Z")));
assert.ok(cronMatches("0 0 2 * *", at("2026-12-02T00:00:00Z")));
for (const bad of ["* * * *", "60 * * * *", "*/0 * * * *", "0 0 * * MON"]) assert.throws(() => cronMatches(bad, new Date()), bad);

// Every real schedule parses, and the ready pool runs 30 times an hour.
for (const [name, job] of Object.entries(CRON_JOBS)) assert.doesNotThrow(() => cronMatches(job.schedule, new Date()), name);
let hits = 0;
for (let m = 0; m < 60; m++) if (cronMatches(CRON_JOBS["ready-pool-reconcile"].schedule, new Date(Date.UTC(2026, 11, 2, 10, m)))) hits++;
assert.equal(hits, 30);

console.log("jobs-local expr: ok");
