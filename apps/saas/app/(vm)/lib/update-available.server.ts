import "server-only";
import type { VmAnsibleSource, VmSoftware } from "@/lib/db/schema/vm";
import { softwareView } from "./software.schema";
import {
  AGED_MS,
  allowsUnverified,
  availableView,
  parseGitHubRepo,
  pickEligibleCommit,
  UNKNOWN_AVAILABLE,
  type UpdateAvailableView,
  type UpstreamCommit,
} from "./update-available";
import { githubHeaders } from "./github-api.server";
import { releasesAt } from "./releases.server";
import { ansibleUpdateAllowUnverified } from "./ansible-source";

/**
 * Asking GitHub what a box could update to, once per branch rather than once per page.
 *
 * Three surfaces want this answer — the agent's Software section, the firewall's page, and a
 * marker on every agent card — and the overview draws N cards at once. Unauthenticated GitHub
 * allows 60 requests an hour per IP, so an uncached lookup on a five-agent overview would spend
 * the whole budget in a few page loads and then start reporting "could not check" to everybody.
 *
 * The cache is per server instance and deliberately dumb: a small map, a TTL, no invalidation. The
 * thing it caches changes a few times a week and is never used to decide what gets installed, so
 * serving a ten-minute-old answer costs nothing. A failure is cached too, for much less time, so a
 * rate-limited instance does not turn every page load into another rejected request.
 */

/** How long a good answer is reused. Upstream moves in days; pages are drawn in seconds. */
const TTL_MS = 10 * 60_000;

/** How long a failure is reused. Long enough to stop a hammering loop, short enough to recover. */
const FAILURE_TTL_MS = 60_000;

/** GitHub's newest-first page. One page is plenty: the eligible commit is within a day or two of the tip. */
const PER_PAGE = 30;

/**
 * Short on purpose: this runs inside a console page's render. Nothing here is load-bearing — a
 * lookup that does not answer in time becomes "could not check", which is a line of text, while a
 * generous timeout would become seconds of blank page.
 */
const LOOKUP_TIMEOUT_MS = 2500;

type Answer = { commits: readonly UpstreamCommit[] | null; reason: string | null };
type Entry = { at: number; ttl: number } & Answer;

const cache = new Map<string, Entry>();

/**
 * Lookups in flight, so concurrent misses for one branch share a request.
 *
 * The cache alone does not cover this: it is only written when an answer comes back, so two page
 * renders a few milliseconds apart both miss, both fetch, and both spend a request from an hourly
 * budget of sixty. Overview and the agents list are routinely open in two tabs.
 */
const inFlight = new Map<string, Promise<Answer>>();

/** Test seam: the cache outlives a test file's cases otherwise. */
export function __clearUpdateAvailableCache(): void {
  cache.clear();
  inFlight.clear();
  candidateCache.clear();
}

function envAllowsUnverified(): boolean {
  return ansibleUpdateAllowUnverified();
}

/**
 * The commits of one branch, newest first. Cached, including the failure.
 *
 * `branch` may be empty, meaning "whatever that repo's default branch is" — the same absence
 * cloud-init passes on, so asking GitHub without a `sha` resolves it the same way the box does.
 */
async function branchCommits(repoUrl: string, branch: string): Promise<Answer> {
  const key = `${repoUrl}#${branch}`;
  const hit = cache.get(key);
  const now = Date.now();
  if (hit && now - hit.at < hit.ttl) return { commits: hit.commits, reason: hit.reason };

  const pending = inFlight.get(key);
  if (pending) return pending;
  const run = fetchBranchCommits(key, repoUrl, branch).finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

async function fetchBranchCommits(key: string, repoUrl: string, branch: string): Promise<Answer> {
  const now = Date.now();
  const parsed = parseGitHubRepo(repoUrl);
  if (!parsed) {
    // Not a GitHub URL — a developer's own tunnel, say. There is nothing to ask, and that will not
    // change in ten minutes, so cache it for the full TTL.
    const miss = { commits: null, reason: "This box updates from somewhere the console can’t check." };
    cache.set(key, { at: now, ttl: TTL_MS, ...miss });
    return miss;
  }

  const url = new URL(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}/commits`);
  url.searchParams.set("per_page", String(PER_PAGE));
  if (branch) url.searchParams.set("sha", branch);

  let out: Answer;
  try {
    const res = await fetch(url, { headers: githubHeaders("application/vnd.github+json"), signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS), cache: "no-store" });
    if (!res.ok) {
      out = {
        commits: null,
        reason:
          res.status === 403 || res.status === 429
            ? "GitHub is limiting how often the console can check. Try again in a minute."
            : "The console could not reach GitHub to check for newer software.",
      };
    } else {
      const body = (await res.json()) as unknown;
      out = { commits: parseCommits(body), reason: null };
      if (!out.commits) out = { commits: null, reason: "GitHub answered with something the console didn’t understand." };
    }
  } catch {
    // Timeout, DNS, TLS — all the same to the person reading the page.
    out = { commits: null, reason: "The console could not reach GitHub to check for newer software." };
  }
  cache.set(key, { at: now, ttl: out.commits ? TTL_MS : FAILURE_TTL_MS, ...out });
  return out;
}

/**
 * When the console last asked GitHub about these boxes' branches: the oldest answer it is serving,
 * so "checked 4 minutes ago" is never fresher than the staler of two branches. Null when none of
 * them has an answer in the cache (no source recorded, or nothing asked yet on this instance).
 */
export function upstreamCheckedAt(boxes: readonly { ansibleSource: VmAnsibleSource | null }[]): Date | null {
  let oldest: number | null = null;
  for (const box of boxes) {
    if (!box.ansibleSource) continue;
    const hit = cache.get(`${box.ansibleSource.repoUrl}#${box.ansibleSource.branch}`);
    if (hit && (oldest === null || hit.at < oldest)) oldest = hit.at;
  }
  return oldest === null ? null : new Date(oldest);
}

/** GitHub's commit list, reduced to the two fields the rule needs. Null when it is not that shape. */
export function parseCommits(body: unknown): readonly UpstreamCommit[] | null {
  if (!Array.isArray(body)) return null;
  const out: UpstreamCommit[] = [];
  // Tracked separately from `out.length`: a branch with no commits and a page of rows we could not
  // read both end with an empty list, and only the first is "nothing to install". Reporting the
  // second as an empty branch would state a confident falsehood — and cache it for ten minutes
  // rather than the one a failure gets.
  for (const row of body) {
    const sha = (row as { sha?: unknown }).sha;
    const commit = (row as { commit?: { committer?: { date?: unknown } } }).commit;
    const date = commit?.committer?.date;
    // The committer date, not the author date: a rebased or cherry-picked commit keeps its
    // original author date, and aging by that would let a commit pushed minutes ago count as a
    // day old. Skipping a malformed row beats failing the whole lookup over one.
    if (typeof sha === "string" && sha.length >= 7 && typeof date === "string" && Number.isFinite(Date.parse(date))) {
      out.push({ sha, date });
    }
  }
  if (body.length > 0 && out.length === 0) return null;
  return out;
}

/** What a box would install if Update were pressed now, and whether that differs from what it runs. */
export async function updateAvailableFor(
  box: { ansibleSource: VmAnsibleSource | null; software: VmSoftware | null; softwareAt?: Date | null },
  now: Date = new Date(),
): Promise<UpdateAvailableView> {
  const source = box.ansibleSource;
  // A box with no recorded source predates the column. We do not know where it updates from, so we
  // do not claim to know whether it is current.
  if (!source) return { ...UNKNOWN_AVAILABLE, reason: "The console doesn’t know where this box updates from." };

  const { commits, reason } = await branchCommits(source.repoUrl, source.branch);
  if (!commits) return { ...UNKNOWN_AVAILABLE, reason };

  const upstream = pickEligibleCommit(commits, { allowUnverified: allowsUnverified(source, envAllowsUnverified()), now });
  if (!upstream) {
    // The branch exists and we read it; nothing on it is old enough yet. This is the same answer
    // the box itself would give, worded as the box words it.
    return { ...UNKNOWN_AVAILABLE, reason: "Nothing on the branch is 24 hours old yet, so there is nothing to install." };
  }
  // Names only: a releases file the console cannot read leaves the dates in its place.
  const releases = await releasesAt(source.repoUrl, upstream.sha);
  return availableView(softwareView(box.software, box.softwareAt ?? null), upstream, null, releases);
}

/**
 * The same answer for a list of boxes, for the agent cards.
 *
 * Boxes of one organisation usually share a repo and branch, and identical lookups already
 * collapse onto one request (`inFlight`). What this adds is the case where they do not: an org
 * with dev-secured pairs on different branches would otherwise pay one lookup's latency after
 * another inside a server render, multiplying the timeout by the number of branches.
 *
 * `allSettled`, because this is a decoration on a page: one branch GitHub will not answer about
 * must not take the other answers — or the page — down with it.
 */
export async function updateAvailableForMany<T extends { id: string; ansibleSource: VmAnsibleSource | null; software: VmSoftware | null; softwareAt?: Date | null }>(
  boxes: readonly T[],
  now: Date = new Date(),
): Promise<Map<string, UpdateAvailableView>> {
  const settled = await Promise.allSettled(boxes.map((box) => updateAvailableFor(box, now)));
  const out = new Map<string, UpdateAvailableView>();
  settled.forEach((r, i) => {
    out.set(boxes[i]!.id, r.status === "fulfilled" ? r.value : UNKNOWN_AVAILABLE);
  });
  return out;
}

/**
 * What the nightly automatic update would install on a box pinned to this repo and branch: the
 * newest commit at least 24 hours old, asked exactly as `cc-reprovision` asks in auto mode
 * (`commits?until=<now-24h>&per_page=1&sha=<branch>`). Auto mode ignores `update_allow_unverified`,
 * so this does too, which is why the Update button's answer (`updateAvailableFor`) is not reused.
 *
 * Used to decide which boxes the nightly run leaves alone (`auto-update-guard.ts`), never what they
 * install. A null commit means the console could not find out, and the caller fails closed.
 *
 * Cached for a few minutes, so one hourly run over many organizations asks GitHub once. A cached
 * answer can only be older than the box's own, which skips more boxes, never fewer.
 */
const CANDIDATE_TTL_MS = 5 * 60_000;
const candidateCache = new Map<string, { at: number; answer: Promise<{ commit: UpstreamCommit | null; reason: string | null }> }>();

export function autoUpdateCandidate(
  repoUrl: string,
  branch: string,
  now: Date = new Date(),
): Promise<{ commit: UpstreamCommit | null; reason: string | null }> {
  const key = `${repoUrl}#${branch}`;
  const hit = candidateCache.get(key);
  if (hit && Math.abs(now.getTime() - hit.at) < CANDIDATE_TTL_MS) return hit.answer;
  const answer = fetchAutoUpdateCandidate(repoUrl, branch, now);
  candidateCache.set(key, { at: now.getTime(), answer });
  // A failure is not kept: the next organization in the run asks again.
  void answer.then((a) => {
    if (!a.commit && candidateCache.get(key)?.answer === answer) candidateCache.delete(key);
  });
  return answer;
}

async function fetchAutoUpdateCandidate(repoUrl: string, branch: string, now: Date): Promise<{ commit: UpstreamCommit | null; reason: string | null }> {
  const parsed = parseGitHubRepo(repoUrl);
  if (!parsed) return { commit: null, reason: "This box updates from somewhere the console can’t check." };
  const url = new URL(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}/commits`);
  url.searchParams.set("until", new Date(now.getTime() - AGED_MS).toISOString().replace(/\.\d{3}Z$/, "Z"));
  url.searchParams.set("per_page", "1");
  if (branch) url.searchParams.set("sha", branch);
  try {
    const res = await fetch(url, { headers: githubHeaders("application/vnd.github+json"), signal: AbortSignal.timeout(10_000), cache: "no-store" });
    if (!res.ok) return { commit: null, reason: `GitHub answered ${res.status}.` };
    const commits = parseCommits((await res.json()) as unknown);
    if (!commits) return { commit: null, reason: "GitHub answered with something the console didn’t understand." };
    const commit = commits[0] ?? null;
    // Same guard as the box: never trust a commit younger than a day, whatever GitHub returned.
    if (!commit || Date.parse(commit.date) > now.getTime() - AGED_MS) {
      return { commit: null, reason: "Nothing on the branch is 24 hours old yet." };
    }
    return { commit, reason: null };
  } catch {
    return { commit: null, reason: "The console could not reach GitHub." };
  }
}
