/**
 * The newest standalone release: asked of GitHub with no Next data cache, held two minutes in memory,
 * and the last answer kept for an hour when GitHub cannot be read (REPORT-adopt-live B3).
 * Run: node scripts/run-tests.mjs unit "app/(vm)/lib/adopted-release"
 */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { adoptedReleaseVersion, forgetAdoptedRelease } from "./adopted-release.server";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  forgetAdoptedRelease();
  delete process.env.ADOPTED_RELEASE_VERSION;
});

function github(tags: Array<string | null>): { calls: RequestInit[] } {
  const seen = { calls: [] as RequestInit[] };
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    seen.calls.push(init ?? {});
    const tag = tags.shift();
    return tag === null || tag === undefined ? new Response("no", { status: 503 }) : Response.json({ tag_name: tag });
  }) as typeof fetch;
  return seen;
}

test("never Next's data cache: a restart asks GitHub again", async () => {
  const seen = github(["v0.15.0"]);
  assert.equal(await adoptedReleaseVersion(0), "0.15.0");
  assert.equal(seen.calls[0]?.cache, "no-store");
  assert.equal((seen.calls[0] as { next?: unknown }).next, undefined);
});

test("held two minutes, then asked again", async () => {
  const seen = github(["v0.15.0", "v0.15.1"]);
  assert.equal(await adoptedReleaseVersion(0), "0.15.0");
  assert.equal(await adoptedReleaseVersion(119_000), "0.15.0");
  assert.equal(seen.calls.length, 1);
  assert.equal(await adoptedReleaseVersion(121_000), "0.15.1");
  assert.equal(seen.calls.length, 2);
});

test("GitHub down: the last answer for an hour, then nothing", async () => {
  github(["v0.15.0", null, null]);
  assert.equal(await adoptedReleaseVersion(0), "0.15.0");
  assert.equal(await adoptedReleaseVersion(10 * 60_000), "0.15.0");
  assert.equal(await adoptedReleaseVersion(61 * 60_000), null);
});

test("a failed answer is not asked again for two minutes", async () => {
  const seen = github([null, "v0.15.0"]);
  assert.equal(await adoptedReleaseVersion(0), null);
  assert.equal(await adoptedReleaseVersion(60_000), null);
  assert.equal(seen.calls.length, 1);
  assert.equal(await adoptedReleaseVersion(121_000), "0.15.0");
  assert.equal(seen.calls.length, 2);
});

test("a pin wins and is not asked of GitHub", async () => {
  const seen = github([]);
  process.env.ADOPTED_RELEASE_VERSION = "v0.14.2";
  assert.equal(await adoptedReleaseVersion(0), "0.14.2");
  assert.equal(seen.calls.length, 0);
});
