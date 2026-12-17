import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { PROD_ANSIBLE_REPO } from "./ansible-source";
import { __clearReleasesCache } from "./releases.server";
import { __clearUpdateAvailableCache, parseCommits, updateAvailableFor, updateAvailableForMany } from "./update-available.server";
import type { VmSoftware } from "@/lib/db/schema/vm";

/**
 * The lookup itself: what it makes of GitHub's answer, and that it asks once rather than once per
 * card. The cache is the reason this feature can go on the overview at all — unauthenticated GitHub
 * allows 60 requests an hour, and a five-agent overview would otherwise spend the budget in a few
 * page loads and start telling everybody it could not check.
 */

const NOW = new Date("2026-09-27T12:00:00.000Z");
const at = (msAgo: number) => new Date(NOW.getTime() - msAgo).toISOString();
const DAY = 24 * 60 * 60_000;

const realFetch = globalThis.fetch;
/** Requests for branch commits. releases.json reads are counted apart, in `releaseCalls`. */
let calls: string[] = [];
let releaseCalls: string[] = [];
/** What GitHub answers for releases.json at a commit. Default: the commit has no such file. */
let releasesAnswer: (url: string) => { status?: number; body?: unknown } = () => ({ status: 404, body: { message: "Not Found" } });

/** GitHub's shape, reduced to the fields the parser reads. */
function ghCommits(rows: Array<{ sha: string; msAgo: number }>) {
  return rows.map(({ sha, msAgo }) => ({ sha, commit: { committer: { date: at(msAgo) } } }));
}

function stubFetch(handler: (url: string) => { status?: number; body?: unknown }) {
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    const isReleases = url.includes("/contents/releases.json");
    (isReleases ? releaseCalls : calls).push(url);
    const { status = 200, body = [] } = isReleases ? releasesAnswer(url) : handler(url);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
}

const software = (commit: string, msAgo: number): VmSoftware => ({
  agent: null,
  release: { commit, commitDate: at(msAgo), installedAt: at(msAgo) },
  openclaw: null,
});

const box = (id: string, commit: string, msAgo: number, branch = "main") => ({
  id,
  ansibleSource: { repoUrl: PROD_ANSIBLE_REPO, branch, allowUnverified: false },
  software: software(commit, msAgo),
  softwareAt: new Date(NOW.getTime() - msAgo),
});

beforeEach(() => {
  calls = [];
  releaseCalls = [];
  releasesAnswer = () => ({ status: 404, body: { message: "Not Found" } });
  __clearUpdateAvailableCache();
  __clearReleasesCache();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  __clearUpdateAvailableCache();
  __clearReleasesCache();
});

// ---- parseCommits ----

test("parseCommits reads the committer date, not the author date", () => {
  // A rebased commit keeps its original author date; aging by that would let something pushed
  // minutes ago count as a day old and bypass the whole delay.
  const parsed = parseCommits([
    { sha: "aaa1111bbb", commit: { author: { date: at(30 * DAY) }, committer: { date: at(60_000) } } },
  ]);
  assert.equal(parsed?.length, 1);
  assert.equal(parsed?.[0]?.date, at(60_000));
});

test("parseCommits drops malformed rows instead of failing the lookup", () => {
  const parsed = parseCommits([
    { sha: "ok11111", commit: { committer: { date: at(DAY) } } },
    { sha: "short" },
    { sha: "nodate1", commit: { committer: {} } },
    { sha: "baddate", commit: { committer: { date: "nope" } } },
    { commit: { committer: { date: at(DAY) } } },
  ]);
  assert.deepEqual(parsed?.map((c) => c.sha), ["ok11111"]);
});

test("parseCommits refuses a body that is not a list", () => {
  assert.equal(parseCommits({ message: "Not Found" }), null);
  assert.equal(parseCommits(null), null);
  assert.deepEqual(parseCommits([]), []);
});

// ---- updateAvailableFor ----

test("updateAvailableFor offers the newest aged commit and names the branch it asked about", async () => {
  stubFetch(() => ({ body: ghCommits([{ sha: "7a5f9c2e0011", msAgo: 60_000 }, { sha: "b1d4e8f30022", msAgo: 2 * DAY }]) }));
  const view = await updateAvailableFor(box("vm1", "0c9a7b5d0033", 20 * DAY), NOW);
  assert.equal(view.state, "available");
  assert.equal(view.shortCommit, "b1d4e8f", "the tip is under 24h old, so it is not on offer");
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /repos\/madarco\/controlclaw-ansible\/commits/);
  assert.match(calls[0]!, /sha=main/);
});

test("updateAvailableFor says so when the branch has nothing old enough yet", async () => {
  stubFetch(() => ({ body: ghCommits([{ sha: "7a5f9c2e0011", msAgo: 60_000 }]) }));
  const view = await updateAvailableFor(box("vm1", "0c9a7b5d0033", 20 * DAY), NOW);
  assert.equal(view.state, "unknown");
  assert.match(view.reason ?? "", /24 hours old/);
});

test("updateAvailableFor takes the branch tip for a box built with the rule relaxed", async () => {
  stubFetch(() => ({ body: ghCommits([{ sha: "7a5f9c2e0011", msAgo: 60_000 }, { sha: "b1d4e8f30022", msAgo: 2 * DAY }]) }));
  const view = await updateAvailableFor(
    { ...box("vm1", "0c9a7b5d0033", 20 * DAY), ansibleSource: { repoUrl: PROD_ANSIBLE_REPO, branch: "main", allowUnverified: true } },
    NOW,
  );
  assert.equal(view.shortCommit, "7a5f9c2");
});

test("updateAvailableFor omits sha when the box was pinned to no branch", async () => {
  // An empty branch means "that repo's default branch", the same absence cloud-init passes on.
  stubFetch(() => ({ body: ghCommits([{ sha: "b1d4e8f30022", msAgo: 2 * DAY }]) }));
  await updateAvailableFor({ ...box("vm1", "0c9a7b5d0033", 20 * DAY), ansibleSource: { repoUrl: PROD_ANSIBLE_REPO, branch: "" } }, NOW);
  assert.doesNotMatch(calls[0]!, /sha=/);
});

test("updateAvailableFor does not claim to know about a box with no recorded source", async () => {
  stubFetch(() => ({ body: [] }));
  const view = await updateAvailableFor({ ansibleSource: null, software: software("abc1234", DAY), softwareAt: NOW }, NOW);
  assert.equal(view.state, "unknown");
  assert.match(view.reason ?? "", /doesn’t know where/);
  assert.equal(calls.length, 0, "nothing to ask");
});

test("updateAvailableFor reports a rate limit as its own reason", async () => {
  stubFetch(() => ({ status: 403 }));
  const view = await updateAvailableFor(box("vm1", "0c9a7b5d0033", 20 * DAY), NOW);
  assert.equal(view.state, "unknown");
  assert.match(view.reason ?? "", /limiting how often/);
});

test("updateAvailableFor survives a lookup that throws", async () => {
  globalThis.fetch = (async () => {
    throw new Error("ENOTFOUND");
  }) as typeof globalThis.fetch;
  const view = await updateAvailableFor(box("vm1", "0c9a7b5d0033", 20 * DAY), NOW);
  assert.equal(view.state, "unknown");
  assert.match(view.reason ?? "", /could not reach GitHub/);
});

test("updateAvailableFor never asks GitHub about a source it cannot parse", async () => {
  stubFetch(() => ({ body: [] }));
  const view = await updateAvailableFor(
    { ...box("vm1", "0c9a7b5d0033", 20 * DAY), ansibleSource: { repoUrl: "https://tunnel.example.com/ansible.git", branch: "main" } },
    NOW,
  );
  assert.equal(view.state, "unknown");
  assert.match(view.reason ?? "", /can’t check/);
  assert.equal(calls.length, 0);
});

// ---- the cache ----

test("a whole list of agents on one branch costs one request", async () => {
  stubFetch(() => ({ body: ghCommits([{ sha: "b1d4e8f30022", msAgo: 2 * DAY }]) }));
  const boxes = [box("vm1", "old1", 20 * DAY), box("vm2", "old2", 20 * DAY), box("vm3", "b1d4e8f30022", 2 * DAY)];
  const out = await updateAvailableForMany(boxes, NOW);
  assert.equal(calls.length, 1, "one lookup, however many cards");
  assert.equal(out.get("vm1")?.state, "available");
  assert.equal(out.get("vm2")?.state, "available");
  assert.equal(out.get("vm3")?.state, "current", "already on it");
});

test("two branches are two lookups, and neither answer leaks into the other", async () => {
  stubFetch((url) => ({
    body: url.includes("sha=other")
      ? ghCommits([{ sha: "e2f0a1b40044", msAgo: 3 * DAY }])
      : ghCommits([{ sha: "b1d4e8f30022", msAgo: 2 * DAY }]),
  }));
  const out = await updateAvailableForMany([box("vm1", "old1", 20 * DAY), box("vm2", "old2", 20 * DAY, "other")], NOW);
  assert.equal(calls.length, 2);
  assert.equal(out.get("vm1")?.shortCommit, "b1d4e8f");
  assert.equal(out.get("vm2")?.shortCommit, "e2f0a1b");
});

test("concurrent misses for one branch share a single request", async () => {
  // The cache is written only when an answer comes back, so two renders a few milliseconds apart
  // both miss. Without the in-flight map that is two requests from an hourly budget of sixty —
  // and Overview plus the agents list in two tabs is the ordinary case, not a rare one.
  let release: (() => void) | null = null;
  const gate = new Promise<void>((r) => (release = r));
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.includes("/contents/releases.json")) {
      releaseCalls.push(url);
      return new Response("{}", { status: 404 });
    }
    calls.push(url);
    await gate;
    return new Response(JSON.stringify(ghCommits([{ sha: "b1d4e8f30022", msAgo: 2 * DAY }])), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof globalThis.fetch;

  const both = Promise.all([
    updateAvailableFor(box("vm1", "0c9a7b5d0033", 20 * DAY), NOW),
    updateAvailableFor(box("vm2", "0c9a7b5d0033", 20 * DAY), NOW),
  ]);
  release!();
  const [a, b] = await both;
  assert.equal(calls.length, 1);
  assert.equal(releaseCalls.length, 1, "the releases file at the offered commit is shared too");
  assert.equal(a.shortCommit, "b1d4e8f");
  assert.equal(b.shortCommit, "b1d4e8f");
});

test("a failed lookup is cached too, so a rate-limited instance stops hammering", async () => {
  stubFetch(() => ({ status: 403 }));
  await updateAvailableForMany([box("vm1", "o1", 20 * DAY), box("vm2", "o2", 20 * DAY), box("vm3", "o3", 20 * DAY)], NOW);
  assert.equal(calls.length, 1);
});

// ---- releases.json ----

const RELEASES = [
  { version: "1.2.0", date: "2026-09-25", changes: ["Phone calls connect faster.", "Fixed a stuck update."] },
  { version: "1.1.0", date: "2026-09-20", changes: ["Meetings answer to their names."] },
  { version: "1.0.0", commit: "0c9a7b5d0033aa", date: "2026-09-01", changes: ["First numbered release."] },
];

test("the offer names both versions and lists the changes in between, read at the offered commit", async () => {
  stubFetch(() => ({ body: ghCommits([{ sha: "b1d4e8f30022", msAgo: 2 * DAY }]) }));
  releasesAnswer = () => ({ body: RELEASES });
  // An old box: no version in its report, but its commit is the one 1.0.0 names.
  const view = await updateAvailableFor(box("vm1", "0c9a7b5d0033", 20 * DAY), NOW);
  assert.equal(view.state, "available");
  assert.equal(view.fromVersion, "1.0.0");
  assert.equal(view.toVersion, "1.2.0");
  assert.deepEqual(view.changes, { lines: ["Phone calls connect faster.", "Fixed a stuck update.", "Meetings answer to their names."], more: 0 });
  assert.equal(releaseCalls.length, 1);
  assert.match(releaseCalls[0]!, /repos\/madarco\/controlclaw-ansible\/contents\/releases\.json\?ref=b1d4e8f30022$/);
});

test("a box that reports its version gets only the releases after it", async () => {
  stubFetch(() => ({ body: ghCommits([{ sha: "b1d4e8f30022", msAgo: 2 * DAY }]) }));
  releasesAnswer = () => ({ body: RELEASES });
  const b = box("vm1", "5e5e5e5e5e5e", 10 * DAY);
  b.software.release!.version = "1.1.0";
  const view = await updateAvailableFor(b, NOW);
  assert.equal(view.fromVersion, "1.1.0");
  assert.deepEqual(view.changes.lines, ["Phone calls connect faster.", "Fixed a stuck update."]);
});

test("a commit with no releases file falls back to dates, and the answer is kept", async () => {
  stubFetch(() => ({ body: ghCommits([{ sha: "b1d4e8f30022", msAgo: 2 * DAY }]) }));
  const view = await updateAvailableFor(box("vm1", "0c9a7b5d0033", 20 * DAY), NOW);
  assert.equal(view.state, "available");
  assert.match(view.fromVersion ?? "", /^\d+ \w+ build$/);
  assert.match(view.toVersion ?? "", /^\d+ \w+ build$/);
  assert.deepEqual(view.changes, { lines: [], more: 0 });
  // A file at a commit never changes, so the 404 is not asked again.
  __clearUpdateAvailableCache();
  await updateAvailableFor(box("vm1", "0c9a7b5d0033", 20 * DAY), NOW);
  assert.equal(releaseCalls.length, 1);
});

test("a failed releases read does not fail the offer, and is retried later", async () => {
  stubFetch(() => ({ body: ghCommits([{ sha: "b1d4e8f30022", msAgo: 2 * DAY }]) }));
  releasesAnswer = () => ({ status: 500, body: {} });
  const view = await updateAvailableFor(box("vm1", "0c9a7b5d0033", 20 * DAY), NOW);
  assert.equal(view.state, "available");
  assert.match(view.toVersion ?? "", /build$/);
  assert.equal(releaseCalls.length, 1);
});

test("a box already on the newest version but another commit is told which build is on offer", async () => {
  stubFetch(() => ({ body: ghCommits([{ sha: "b1d4e8f30022", msAgo: 2 * DAY }]) }));
  releasesAnswer = () => ({ body: RELEASES });
  const b = box("vm1", "5e5e5e5e5e5e", 10 * DAY);
  b.software.release!.version = "1.2.0";
  const view = await updateAvailableFor(b, NOW);
  assert.equal(view.state, "available");
  assert.match(view.toVersion ?? "", /^1\.2\.0 \(\d+ \w+ build\)$/);
  assert.deepEqual(view.changes.lines, []);
});
