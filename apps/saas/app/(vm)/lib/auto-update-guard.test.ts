import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { MIN_AUTO_AGENT_COMMIT, atOrAfter, autoSkipFor, type AutoCandidate } from "./auto-update-guard";
import { __clearUpdateAvailableCache, autoUpdateCandidate } from "./update-available.server";

/**
 * The nightly update's own skips (docs/features/agent-updates.md): never back to an older release,
 * agents wait for the minimum release, and agents wait when the candidate can't be found.
 */

const V1350 = { sha: "03f4090a2e06aaaaaaaaaaaaaaaaaaaaaaaaaaaa", date: "2026-10-27T18:00:00Z" };
const V1351 = { sha: MIN_AUTO_AGENT_COMMIT.sha, date: MIN_AUTO_AGENT_COMMIT.date };
const V1360 = { sha: "0686ee425ee9bbbbbbbbbbbbbbbbbbbbbbbbbbbb", date: "2026-10-28T16:34:29Z" };
const OLD = { sha: "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", date: "2026-10-01T10:00:00Z" };

const on = (role: "mitm" | "openclaw" | "gbrain", c: { sha: string; date: string } | null) => ({
  role,
  installedCommit: c ? c.sha.slice(0, 12) : null,
  installedDate: c?.date ?? null,
});
const cand = (c: { sha: string; date: string } | null): AutoCandidate => ({ commit: c, reason: c ? null : "GitHub down" });

test("B: a box on the candidate is skipped, any role", () => {
  assert.equal(autoSkipFor(on("mitm", V1351), cand(V1351)), "auto_same");
  assert.equal(autoSkipFor(on("openclaw", V1360), cand(V1360)), "auto_same");
});

test("B: a box on a newer release than the candidate is skipped, any role", () => {
  assert.equal(autoSkipFor(on("mitm", V1360), cand(V1350)), "auto_newer");
  assert.equal(autoSkipFor(on("openclaw", V1360), cand(V1351)), "auto_newer");
  assert.equal(autoSkipFor(on("gbrain", V1360), cand(V1351)), "auto_newer");
});

test("B: a box behind the candidate is updated", () => {
  assert.equal(autoSkipFor(on("mitm", OLD), cand(V1350)), null);
  assert.equal(autoSkipFor(on("openclaw", OLD), cand(V1351)), null);
  assert.equal(autoSkipFor(on("openclaw", V1351), cand(V1360)), null);
});

test("C: agents wait while the candidate is older than 1.35.1; the firewall does not", () => {
  assert.equal(autoSkipFor(on("openclaw", OLD), cand(V1350)), "auto_waiting");
  assert.equal(autoSkipFor(on("gbrain", OLD), cand(V1350)), "auto_waiting");
  assert.equal(autoSkipFor(on("openclaw", null), cand(V1350)), "auto_waiting");
  assert.equal(autoSkipFor(on("mitm", OLD), cand(V1350)), null);
});

test("C: 1.35.1 itself and anything after it pass", () => {
  assert.equal(autoSkipFor(on("openclaw", OLD), cand(V1351)), null);
  assert.equal(autoSkipFor(on("openclaw", OLD), cand(V1360)), null);
  assert.equal(atOrAfter(V1351, MIN_AUTO_AGENT_COMMIT), true);
  assert.equal(atOrAfter(V1350, MIN_AUTO_AGENT_COMMIT), false);
});

test("A: no candidate skips agents (fail closed) and leaves the firewall as before", () => {
  assert.equal(autoSkipFor(on("openclaw", OLD), cand(null)), "auto_unknown");
  assert.equal(autoSkipFor(on("gbrain", OLD), cand(null)), "auto_unknown");
  assert.equal(autoSkipFor(on("mitm", OLD), cand(null)), null);
});

// ---- A: the candidate lookup, against a stubbed GitHub ----

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  __clearUpdateAvailableCache();
});

const NOW = new Date("2026-10-29T03:11:00.000Z");
const REPO = "https://github.com/madarco/controlclaw-ansible";

function stub(answer: () => Response): string[] {
  const calls: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    calls.push(String(url));
    return answer();
  }) as typeof fetch;
  return calls;
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ghRow = (c: { sha: string; date: string }) => ({ sha: c.sha, commit: { committer: { date: c.date } } });

test("A: asks GitHub the way the box does, and caches the answer for the run", async () => {
  const calls = stub(() => json([ghRow(V1350)]));
  const a = await autoUpdateCandidate(REPO, "main", NOW);
  const b = await autoUpdateCandidate(REPO, "main", NOW);
  assert.deepEqual(a, { commit: V1350, reason: null });
  assert.deepEqual(b, a);
  assert.equal(calls.length, 1);
  const url = new URL(calls[0]!);
  assert.equal(url.pathname, "/repos/madarco/controlclaw-ansible/commits");
  assert.equal(url.searchParams.get("until"), "2026-10-28T03:11:00Z");
  assert.equal(url.searchParams.get("per_page"), "1");
  assert.equal(url.searchParams.get("sha"), "main");
});

test("A: GitHub failing, an empty answer, a too-young commit or a non-GitHub repo give no candidate", async () => {
  stub(() => json({ message: "rate limited" }, 403));
  assert.equal((await autoUpdateCandidate(REPO, "main", NOW)).commit, null);
  __clearUpdateAvailableCache();
  stub(() => json([]));
  assert.equal((await autoUpdateCandidate(REPO, "main", NOW)).commit, null);
  __clearUpdateAvailableCache();
  stub(() => json([ghRow({ sha: V1360.sha, date: "2026-10-29T01:00:00Z" })]));
  assert.equal((await autoUpdateCandidate(REPO, "main", NOW)).commit, null);
  __clearUpdateAvailableCache();
  stub(() => {
    throw new Error("network");
  });
  assert.equal((await autoUpdateCandidate(REPO, "main", NOW)).commit, null);
  const calls = stub(() => json([ghRow(V1350)]));
  assert.equal((await autoUpdateCandidate("https://git.example.test/ansible.git", "main", NOW)).commit, null);
  assert.equal(calls.length, 0);
});

test("A: a failure is not cached, so the next organization asks again", async () => {
  stub(() => json({}, 500));
  assert.equal((await autoUpdateCandidate(REPO, "main", NOW)).commit, null);
  await new Promise((r) => setTimeout(r, 0));
  const calls = stub(() => json([ghRow(V1350)]));
  assert.deepEqual((await autoUpdateCandidate(REPO, "main", NOW)).commit, V1350);
  assert.equal(calls.length, 1);
});
