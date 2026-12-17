import "server-only";
import { parseReleases, type Release } from "./releases";
import { parseGitHubRepo } from "./update-available";
import { githubHeaders } from "./github-api.server";

/**
 * releases.json in an ansible repo (releases.ts). Read at one commit for the version names and the
 * changelog in the update dialogs (`releasesAt`), and at the production branch's tip for the public
 * /changelog page (`app/(marketing)/lib/changelog.server.ts`). Both go through `readReleasesFile`.
 *
 * The update dialogs read at the commit an Update would install rather than at the branch tip, so
 * the newest entry is that commit's version and the list stops where it stops. A file at a commit
 * never changes, so a good answer — including "this commit has no releases file" — is kept for the
 * life of the instance; only a failed request is retried, after a minute. The map is bounded
 * because the key space (one entry per upstream commit) grows forever.
 *
 * Through the contents API rather than raw.githubusercontent.com: same token and host as the commit
 * lookup (update-available.server.ts), so one GITHUB_TOKEN covers both.
 */

const FAILURE_TTL_MS = 60_000;
const LOOKUP_TIMEOUT_MS = 2500;
const MAX_ENTRIES = 200;

/**
 * One read of releases.json. `missing` is GitHub's 404 (a commit from before the file existed) or a
 * repo that is not on GitHub; `failed` is anything else that gave no answer. `releases` is null
 * when the file is there but is not a list.
 */
export type ReleasesFileRead = { status: "ok"; releases: Release[] | null } | { status: "missing" } | { status: "failed" };

/** releases.json at `ref` (a commit or a branch) of `repoUrl`. Never throws. */
export async function readReleasesFile(
  repoUrl: string,
  ref: string,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<ReleasesFileRead> {
  const parsed = parseGitHubRepo(repoUrl);
  if (!parsed) return { status: "missing" };
  const url = `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/contents/releases.json?ref=${encodeURIComponent(ref)}`;
  try {
    const res = await (opts.fetchImpl ?? fetch)(url, {
      headers: githubHeaders("application/vnd.github.raw+json"),
      signal: AbortSignal.timeout(opts.timeoutMs ?? LOOKUP_TIMEOUT_MS),
      cache: "no-store",
    });
    if (res.status === 404) return { status: "missing" };
    if (!res.ok) return { status: "failed" };
    return { status: "ok", releases: parseReleases(await res.json()) };
  } catch {
    return { status: "failed" };
  }
}

type Entry = { releases: Release[] | null; failedAt: number | null };

const cache = new Map<string, Entry>();
const inFlight = new Map<string, Promise<Release[] | null>>();

/** Test seam. */
export function __clearReleasesCache(): void {
  cache.clear();
  inFlight.clear();
}

/** Null when the file is missing, unreadable, or the repo is not on GitHub. Never throws. */
export async function releasesAt(repoUrl: string, sha: string): Promise<Release[] | null> {
  const key = `${repoUrl}@${sha}`;
  const hit = cache.get(key);
  if (hit && (hit.failedAt === null || Date.now() - hit.failedAt < FAILURE_TTL_MS)) return hit.releases;

  const pending = inFlight.get(key);
  if (pending) return pending;
  const run = fetchReleases(key, repoUrl, sha).finally(() => inFlight.delete(key));
  inFlight.set(key, run);
  return run;
}

function remember(key: string, entry: Entry): void {
  cache.delete(key);
  cache.set(key, entry);
  // A Map iterates in insertion order, so the first key is the one written longest ago.
  while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
}

async function fetchReleases(key: string, repoUrl: string, sha: string): Promise<Release[] | null> {
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) {
    remember(key, { releases: null, failedAt: null });
    return null;
  }
  const read = await readReleasesFile(repoUrl, sha);
  if (read.status === "failed") {
    remember(key, { releases: null, failedAt: Date.now() });
    return null;
  }
  // A missing file is an answer too, and at a commit it will not change.
  const releases = read.status === "ok" ? read.releases : null;
  remember(key, { releases, failedAt: null });
  return releases;
}
