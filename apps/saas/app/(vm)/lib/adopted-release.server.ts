import "server-only";
import { releaseVersionOf } from "./adopted";

export { releaseVersionOf };

/** Where the standalone firewall and the `controlclaw` CLI are released (standalone/release/release.conf). */
const STANDALONE_REPO = "madarco/controlclaw";

/**
 * How long one answer from GitHub is used. Short, so a new release is offered within minutes of its
 * publication. GitHub allows 60 calls an hour without a token, from one address: one call every two
 * minutes per server process stays well under that.
 */
const FRESH_MS = 2 * 60_000;

/** How long the last answer stands in when GitHub cannot be read: an hour, then nothing is offered. */
const STALE_MS = 60 * 60_000;

/**
 * Held in this process's memory only. The fetch is `no-store`: Next's data cache (`revalidate`)
 * is kept on disk in `.next`, outlives a restart, and answers with the old entry while it refreshes
 * in the background, which is how the console once offered 0.14.0 for 25 minutes after 0.15.0 was
 * out (REPORT-adopt-live B3). A process that starts asks GitHub again.
 */
let held: { version: string; at: number } | null = null;
let asking: Promise<string | null> | null = null;
/**
 * When GitHub last failed to answer. A failure is not asked again for `FRESH_MS` either: without
 * this, every page asked again while GitHub refused (the 60-an-hour limit), which kept it refusing,
 * and each page waited on it.
 */
let failedAt: number | null = null;

/** Forget the held answer (tests). */
export function forgetAdoptedRelease(): void {
  held = null;
  asking = null;
  failedAt = null;
}

async function askGitHub(): Promise<string | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${STANDALONE_REPO}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json" },
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const tag = ((await res.json()) as { tag_name?: unknown }).tag_name;
    return typeof tag === "string" ? releaseVersionOf(tag) : null;
  } catch {
    return null;
  }
}

/**
 * The release an adopted box updates to (`adopted-update.propose {version}`,
 * control-plane-contract.md): the console names it, because a box left to choose takes the newest
 * one its CLI knows, which may be older. An adopted box runs the standalone release (its signed
 * binaries and its image), which is numbered apart from the console's own releases.json, so:
 * `ADOPTED_RELEASE_VERSION` pins it; otherwise the newest release of the public repo on GitHub,
 * asked at most every two minutes per process (`FRESH_MS`). Null when neither can be read.
 *
 * The caller still compares it with the release the machine reports (`adoptedAvailable`): the
 * console never offers a release older than, or the same as, the one installed.
 */
export async function adoptedReleaseVersion(now = Date.now()): Promise<string | null> {
  const pinned = process.env.ADOPTED_RELEASE_VERSION?.trim();
  if (pinned) {
    const version = releaseVersionOf(pinned);
    if (!version) console.error("[adopt] ADOPTED_RELEASE_VERSION is not a release (major.minor.patch)", { pinned });
    return version;
  }
  if (held && now - held.at < FRESH_MS) return held.version;
  const stale = held && now - held.at < STALE_MS ? held.version : null;
  if (failedAt !== null && now - failedAt < FRESH_MS) return stale;
  // One question at a time: a page asking for every agent at once makes one call.
  asking ??= askGitHub().finally(() => {
    asking = null;
  });
  const version = await asking;
  if (version) {
    held = { version, at: now };
    failedAt = null;
    return version;
  }
  failedAt = now;
  return stale;
}
