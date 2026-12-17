import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AGED_MS,
  allowsUnverified,
  availableView,
  parseGitHubRepo,
  pickEligibleCommit,
  sameCommit,
  UNKNOWN_AVAILABLE,
  type UpstreamCommit,
} from "./update-available";
import { availableLine, clockTime, updateRunLine } from "./update-lines";
import type { BoxSoftwareView } from "./software.schema";

/**
 * The rule these tests pin down is the one the box obeys, not one the console invents: the newest
 * commit at least 24h old, unless this box was built with that relaxed. A console that gets it
 * wrong promises an update the box then refuses, which is the confusing pair the feature exists to
 * avoid — so the aging boundary, the "nothing old enough" case and the never-go-backwards rule are
 * each tested at the edge rather than in the middle.
 */

const NOW = new Date("2026-09-27T12:00:00.000Z");
const at = (msAgo: number) => new Date(NOW.getTime() - msAgo).toISOString();

const commit = (sha: string, msAgo: number): UpstreamCommit => ({ sha, date: at(msAgo) });

// ---- parseGitHubRepo ----

test("parseGitHubRepo accepts the forms a box can be pinned to", () => {
  assert.deepEqual(parseGitHubRepo("https://github.com/madarco/controlclaw-ansible.git"), {
    owner: "madarco",
    repo: "controlclaw-ansible",
  });
  assert.deepEqual(parseGitHubRepo("https://github.com/madarco/controlclaw-ansible"), {
    owner: "madarco",
    repo: "controlclaw-ansible",
  });
  assert.deepEqual(parseGitHubRepo("git@github.com:madarco/controlclaw-ansible.git"), {
    owner: "madarco",
    repo: "controlclaw-ansible",
  });
  // A trailing slash is what a copied browser URL carries.
  assert.deepEqual(parseGitHubRepo("https://github.com/madarco/ansible-test/"), { owner: "madarco", repo: "ansible-test" });
});

test("parseGitHubRepo refuses anything it cannot ask GitHub about", () => {
  // A developer's own tunnel: the console must say it cannot check, not guess a repo.
  assert.equal(parseGitHubRepo("https://ansible.example.com/repo.git"), null);
  assert.equal(parseGitHubRepo("https://github.com/madarco"), null);
  assert.equal(parseGitHubRepo("https://github.com/a/b/c"), null);
  assert.equal(parseGitHubRepo(""), null);
});

// ---- pickEligibleCommit ----

test("pickEligibleCommit takes the newest commit that is old enough, not the newest commit", () => {
  const commits = [commit("aaa1111", 60_000), commit("bbb2222", 2 * 60 * 60_000), commit("ccc3333", 30 * 60 * 60_000)];
  const picked = pickEligibleCommit(commits, { allowUnverified: false, now: NOW });
  assert.equal(picked?.sha, "ccc3333", "the two younger commits are not installable yet");
});

test("pickEligibleCommit is inclusive exactly at 24 hours", () => {
  const exactly = pickEligibleCommit([commit("aaa1111", AGED_MS)], { allowUnverified: false, now: NOW });
  assert.equal(exactly?.sha, "aaa1111");
  const justUnder = pickEligibleCommit([commit("aaa1111", AGED_MS - 1000)], { allowUnverified: false, now: NOW });
  assert.equal(justUnder, null);
});

test("pickEligibleCommit returns null when the whole branch is too young", () => {
  const commits = [commit("aaa1111", 60_000), commit("bbb2222", 3 * 60 * 60_000)];
  assert.equal(pickEligibleCommit(commits, { allowUnverified: false, now: NOW }), null);
});

test("pickEligibleCommit takes the tip when the box was built with the rule relaxed", () => {
  const commits = [commit("aaa1111", 60_000), commit("ccc3333", 30 * 60 * 60_000)];
  const picked = pickEligibleCommit(commits, { allowUnverified: true, now: NOW });
  assert.equal(picked?.sha, "aaa1111");
});

test("pickEligibleCommit skips a commit whose date will not parse rather than trusting it", () => {
  const commits = [{ sha: "aaa1111", date: "not a date" }, commit("ccc3333", 30 * 60 * 60_000)];
  assert.equal(pickEligibleCommit(commits, { allowUnverified: false, now: NOW })?.sha, "ccc3333");
});

test("pickEligibleCommit on an empty branch is null in both modes", () => {
  assert.equal(pickEligibleCommit([], { allowUnverified: false, now: NOW }), null);
  assert.equal(pickEligibleCommit([], { allowUnverified: true, now: NOW }), null);
});

// ---- sameCommit ----

test("sameCommit matches an abbreviated SHA against a full one", () => {
  assert.equal(sameCommit("a91f3c4", "a91f3c4d9e2b118f"), true);
  assert.equal(sameCommit("A91F3C4D9E2B118F", "a91f3c4"), true, "case is not identity");
  assert.equal(sameCommit("a91f3c4", "b91f3c4d9e2b118f"), false);
});

test("sameCommit will not call a too-short prefix a match", () => {
  // Four hex characters collide constantly; a box reporting "a91f" must not read as up to date.
  assert.equal(sameCommit("a91f", "a91f3c4d9e2b118f"), false);
  assert.equal(sameCommit("a91f", "a91f"), true, "but identical strings are identical");
});

test("sameCommit treats a missing side as no match", () => {
  assert.equal(sameCommit(null, "a91f3c4"), false);
  assert.equal(sameCommit("a91f3c4", undefined), false);
  assert.equal(sameCommit("", ""), false);
});

// ---- availableView ----

const installed = (commit: string, msAgo: number): BoxSoftwareView => ({
  reportedAt: at(msAgo),
  release: { commit, shortCommit: commit.slice(0, 7), commitDate: at(msAgo), installedAt: at(msAgo) },
  agent: null,
  openclaw: null,
});

test("availableView says available for a newer upstream commit", () => {
  const view = availableView(installed("0c9a7b5d0033", 10 * 24 * 60 * 60_000), commit("b1d4e8f30022", 2 * 24 * 60 * 60_000));
  assert.equal(view.state, "available");
  assert.equal(view.shortCommit, "b1d4e8f");
  assert.equal(view.reason, null);
});

test("availableView says current when the box is already on that commit", () => {
  const view = availableView(installed("b1d4e8f30022", 2 * 24 * 60 * 60_000), commit("b1d4e8f30022", 2 * 24 * 60 * 60_000));
  assert.equal(view.state, "current");
});

test("availableView says current when the box reports a commit that is already ahead", () => {
  // A dev-secured box built from a branch whose tip it has passed. Calling this "available" would
  // offer an update that moves the box backwards.
  const view = availableView(installed("aabbccdd", 60 * 60_000), commit("11223344", 5 * 24 * 60 * 60_000));
  assert.equal(view.state, "current");
});

test("availableView will not judge a box that has never reported its version", () => {
  const view = availableView(null, commit("b1d4e8f30022", 2 * 24 * 60 * 60_000));
  assert.equal(view.state, "unknown");
  assert.match(view.reason ?? "", /hasn’t reported/);
  assert.equal(view.shortCommit, "b1d4e8f", "but it still names what it would install");
});

test("availableView with no upstream answer is unknown and keeps the reason", () => {
  const view = availableView(installed("0c9a7b5d0033", 10 * 24 * 60 * 60_000), null, "GitHub said no");
  assert.equal(view.state, "unknown");
  assert.equal(view.reason, "GitHub said no");
  assert.equal(view.commit, null);
});

// ---- allowsUnverified ----

test("allowsUnverified prefers what the box was built with over the current flag", () => {
  // The flag is read once, at provisioning, and cannot be changed on a running box — so a box
  // built while it was on keeps obeying it after an operator turns it off, and the reverse.
  assert.equal(allowsUnverified({ repoUrl: "r", branch: "b", allowUnverified: true }, false), true);
  assert.equal(allowsUnverified({ repoUrl: "r", branch: "b", allowUnverified: false }, true), false);
});

test("allowsUnverified falls back to the env flag on a row from before it was recorded", () => {
  assert.equal(allowsUnverified({ repoUrl: "r", branch: "b" }, true), true);
  assert.equal(allowsUnverified({ repoUrl: "r", branch: "b" }, false), false);
  assert.equal(allowsUnverified(null, true), true);
});

// ---- the lines ----

test("updateRunLine says nothing when no run has anything to say", () => {
  assert.equal(updateRunLine(null, { failedFallback: "nope" }), null);
  assert.equal(updateRunLine({ phase: "idle", detail: null, ref: null, at: null }, { failedFallback: "nope" }), null);
});

test("updateRunLine covers the gap between the code being accepted and the first report", () => {
  // Blank here is the exact failure this change exists to remove, and it lands in the seconds
  // right after the button press.
  const started = at(20_000);
  for (const progress of [null, { phase: "idle" as const, detail: null, ref: null, at: null }]) {
    const line = updateRunLine(progress, { updating: true, startedAt: started, failedFallback: "nope" });
    assert.equal(line?.tone, "busy");
    assert.equal(line?.startedAt, started);
    assert.match(line?.text ?? "", /report in/);
  }
});

test("updateRunLine lets the box's own outcome win over a change row still in its grace window", () => {
  // Otherwise a run that has just failed would be dragged back to "updating" by its own change.
  const failed = updateRunLine({ phase: "failed", detail: "it broke", ref: null, at: null }, {
    updating: true,
    startedAt: at(20_000),
    failedFallback: "nope",
  });
  assert.equal(failed?.tone, "err");
  const done = updateRunLine({ phase: "done", detail: null, ref: "abc1234def", at: null }, {
    updating: true,
    startedAt: at(20_000),
    failedFallback: "nope",
  });
  assert.equal(done?.tone, "ok");
});

test("updateRunLine carries the start time only while a run is in flight", () => {
  const started = at(5 * 60_000);
  const busy = updateRunLine({ phase: "installing", detail: null, ref: null, at: at(60_000) }, {
    startedAt: started,
    failedFallback: "nope",
  });
  assert.equal(busy?.tone, "busy");
  assert.equal(busy?.startedAt, started);

  const done = updateRunLine({ phase: "done", detail: null, ref: "abc1234def", at: at(60_000) }, {
    startedAt: started,
    failedFallback: "nope",
  });
  assert.equal(done?.startedAt, null, "a finished run is not still going");
});

test("updateRunLine names a finished run's version only when it knows which version that commit is", () => {
  const ref = "abc1234def5678";
  const versioned = (commit: string, msAgo: number, version: string): BoxSoftwareView => {
    const view = installed(commit, msAgo);
    return { ...view, release: { ...view.release!, version } };
  };
  const matching = updateRunLine({ phase: "done", detail: null, ref, at: at(60_000) }, {
    installed: versioned(ref, 2 * 24 * 60 * 60_000, "1.4.0"),
    failedFallback: "nope",
  });
  assert.equal(matching?.tone, "ok");
  assert.equal(matching?.text, "Updated to 1.4.0");

  // A box too old to report a version is named by its build date, never by its commit.
  const unversioned = updateRunLine({ phase: "done", detail: null, ref, at: at(60_000) }, {
    installed: installed(ref, 2 * 24 * 60 * 60_000),
    failedFallback: "nope",
  });
  assert.match(unversioned?.text ?? "", /^Updated to \d+ \w+ build$/);

  // The report has not caught up, but the run installed the update on offer: that names it.
  const offered = updateRunLine({ phase: "done", detail: null, ref, at: at(60_000) }, {
    installed: versioned("99887766", 30 * 24 * 60 * 60_000, "1.2.0"),
    available: { ...UNKNOWN_AVAILABLE, state: "available", commit: ref, shortCommit: "abc1234", toVersion: "1.4.0" },
    failedFallback: "nope",
  });
  assert.equal(offered?.text, "Updated to 1.4.0");

  // Neither: say it finished, and name nothing rather than the previous version.
  const stale = updateRunLine({ phase: "done", detail: "updated to abc1234def56", ref, at: at(60_000) }, {
    installed: versioned("99887766", 30 * 24 * 60 * 60_000, "1.2.0"),
    failedFallback: "nope",
  });
  assert.equal(stale?.text, "The update finished.");
});

test("updateRunLine never shows the commit the box names in its detail", () => {
  const running = updateRunLine({ phase: "running", detail: "ansible-pull abc1234def56", ref: "abc1234def56", at: at(60_000) }, {
    available: { ...UNKNOWN_AVAILABLE, state: "available", commit: "abc1234def56", shortCommit: "abc1234", toVersion: "1.4.0" },
    failedFallback: "nope",
  });
  assert.equal(running?.text, "Installing 1.4.0");
  const resolving = updateRunLine({ phase: "resolving", detail: "pinned to abc1234def56", ref: null, at: at(60_000) }, { failedFallback: "nope" });
  assert.equal(resolving?.text, "Working out which version to install…");
  const task = updateRunLine({ phase: "running", detail: "controlclaw : Install OpenClaw from npm", ref: null, at: at(60_000) }, { failedFallback: "nope" });
  assert.equal(task?.text, "controlclaw : Install OpenClaw from npm", "a detail with no commit in it is still the box's own words");
  for (const detail of ["Downloaded 1048576 bytes", "defaced cache cleared"]) {
    const line = updateRunLine({ phase: "installing", detail, ref: null, at: at(60_000) }, { failedFallback: "nope" });
    assert.equal(line?.text, detail, "a number or a hex-letter word is not a commit");
  }
});

test("updateRunLine does not read a branch ref as a commit", () => {
  // A box with the 24h rule relaxed tracks a branch and reports the BRANCH as its ref — the
  // production path today. "Updated to main" names what it followed, not what it installed, which
  // is what a real run on a dev-secured pair produced ("Updated to t81").
  const onBranch = updateRunLine({ phase: "done", detail: "ansible-pull main", ref: "main", at: at(60_000) }, {
    installed: installed("0d1635047a6e", 2 * 24 * 60 * 60_000),
    failedFallback: "nope",
  });
  assert.equal(onBranch?.tone, "ok");
  assert.match(onBranch?.text ?? "", /^Updated\. Now on \d+ \w+ build$/);
  assert.doesNotMatch(onBranch?.text ?? "", /main/);

  // With nothing reported to fall back on, the box's own detail is better than naming the branch.
  const noRelease = updateRunLine({ phase: "done", detail: "ansible-pull main", ref: "main", at: null }, {
    failedFallback: "nope",
  });
  assert.equal(noRelease?.text, "ansible-pull main");
});

test("updateRunLine prefers the box's own reason when it failed", () => {
  const line = updateRunLine({ phase: "failed", detail: "no commit on main is at least 24h old yet", ref: null, at: null }, {
    failedFallback: "generic",
  });
  assert.equal(line?.tone, "err");
  assert.equal(line?.text, "no commit on main is at least 24h old yet");
  assert.equal(updateRunLine({ phase: "failed", detail: null, ref: null, at: null }, { failedFallback: "generic" })?.text, "generic");
});

test("availableLine keeps the short half separate from the detail", () => {
  // The two are split because the row this sits in cannot shrink: at 375px the heading, this line
  // and the button share the width, and an unsplittable "Update available: a91f3c4 · 25 Sep 2026"
  // pushed the page sideways.
  const avail = { ...UNKNOWN_AVAILABLE, state: "available" as const, commit: "a91f3c4d", shortCommit: "a91f3c4", date: at(2 * 24 * 60 * 60_000), toVersion: "1.4.0" };
  const line = availableLine(avail, { running: false });
  assert.equal(line?.highlight, true);
  assert.equal(line?.text, "Update available");
  assert.equal(line?.detail, ": 1.4.0", "the version, never the commit");

  assert.equal(availableLine(avail, { running: true }), null, "not while the update is already running");

  const current = availableLine({ ...UNKNOWN_AVAILABLE, state: "current" }, { running: false });
  assert.deepEqual(current, { text: "Up to date", detail: null, highlight: false });
});

test("availableLine gives no beside-the-button line when we cannot tell", () => {
  // The reason is a sentence and belongs in the section body (`UpdateUnknownReason`), not in a row
  // that cannot wrap.
  for (const reason of ["GitHub is unreachable.", null]) {
    assert.equal(availableLine({ ...UNKNOWN_AVAILABLE, reason }, { running: false }), null);
  }
  assert.equal(availableLine(null, { running: false }), null);
});

test("clockTime is null on a date it cannot read", () => {
  assert.equal(clockTime("not a date"), null);
  assert.match(clockTime(NOW.toISOString()) ?? "", /^\d{2}:\d{2}$/);
});
