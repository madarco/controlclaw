import assert from "node:assert/strict";
import {
  ANSIBLE_COMMIT_LABEL,
  BASE_IMAGE_CANDIDATE_LABEL,
  BASE_IMAGE_LABEL,
  BASE_IMAGE_PROMOTED_LABEL,
} from "./base-image";
import {
  listBaseImages,
  ansibleBranchTip,
  promoteBaseImage,
  pruneBaseImages,
  retireOldBaseImages,
  type BaseImageSnapshot,
} from "./base-image.server";
import { resolveBaseImage } from "./hetzner";

const MAIN = "a".repeat(40);
const NEXT = "b".repeat(40);
const OLD = "c".repeat(40);

function snapshot(id: number, commit = MAIN, labels: Record<string, string> = {}): BaseImageSnapshot {
  return {
    id,
    created: new Date(Date.UTC(2026, 0, id)).toISOString(),
    description: `test image ${id}`,
    status: "available",
    labels: { [BASE_IMAGE_CANDIDATE_LABEL]: "", [ANSIBLE_COMMIT_LABEL]: commit, ...labels },
  };
}

/** Stateful provider: assert the safety invariant at the actual DELETE request. */
function provider(initial: BaseImageSnapshot[]) {
  const images = new Map(initial.map((image) => [image.id, structuredClone(image)]));
  const calls: string[] = [];
  const state = {
    images,
    calls,
    main: MAIN,
    next: NEXT as string | null,
    githubUnavailable: false,
    nextError: undefined as { status: number; message: string } | undefined,
    pageSize: 2,
    beforeRead: undefined as ((image: BaseImageSnapshot) => void) | undefined,
  };
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    const method = options.method ?? "GET";
    calls.push(`${method} ${url.pathname}${url.search}`);
    if (url.hostname === "api.github.com") {
      assert.equal(method, "GET");
      if (state.githubUnavailable) return Response.json({}, { status: 503 });
      if (url.pathname.endsWith("/next") && state.nextError) {
        return Response.json({ message: state.nextError.message }, { status: state.nextError.status });
      }
      const sha = url.pathname.endsWith("/next") ? state.next : state.main;
      return sha ? Response.json({ sha }) : Response.json({}, { status: 404 });
    }
    assert.equal(url.hostname, "api.hetzner.cloud");
    assert.equal(new Headers(options.headers).get("Authorization"), "Bearer test-token");
    if (url.pathname === "/v1/images") {
      assert.equal(method, "GET");
      const label = url.searchParams.get("label_selector")!;
      const status = url.searchParams.get("status");
      const filtered = [...images.values()]
        .filter((image) => label in image.labels && (!status || image.status === status))
        .sort((a, b) => b.created.localeCompare(a.created));
      const page = Number(url.searchParams.get("page") ?? "1");
      const start = (page - 1) * state.pageSize;
      return Response.json({
        images: filtered.slice(start, start + state.pageSize),
        meta: { pagination: { next_page: start + state.pageSize < filtered.length ? page + 1 : null } },
      });
    }
    const match = url.pathname.match(/^\/v1\/images\/(\d+)$/);
    assert.ok(match, `Unexpected request ${method} ${url}`);
    const image = images.get(Number(match[1]));
    assert.ok(image, `Unknown image ${match[1]}`);
    if (method === "GET") {
      state.beforeRead?.(image);
      return Response.json({ image });
    }
    if (method === "PUT") {
      const body = JSON.parse(String(options.body)) as { labels: Record<string, string> };
      image.labels = body.labels;
      return Response.json({ image });
    }
    assert.equal(method, "DELETE");
    assert.ok(!(BASE_IMAGE_LABEL in image.labels), `DELETE attempted on live image ${image.id}`);
    images.delete(image.id);
    return new Response(null, { status: 204 });
  };
  return state;
}

let failures = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures++;
    console.error(`FAIL ${name}`, error);
  }
}

async function main() {
  const fetchBefore = globalThis.fetch;
  const envBefore = {
    CONTROLCLAW_HCLOUD_TOKEN: process.env.CONTROLCLAW_HCLOUD_TOKEN,
    USE_CANDIDATE_BASE_IMAGE: process.env.USE_CANDIDATE_BASE_IMAGE,
  };
  process.env.CONTROLCLAW_HCLOUD_TOKEN = "test-token";
  delete process.env.USE_CANDIDATE_BASE_IMAGE;
  try {
    await check("promotes a ready matching candidate, preserves labels and keeps the previous live image", async () => {
      const state = provider([snapshot(1, OLD, { [BASE_IMAGE_LABEL]: "" }), snapshot(2, MAIN, { custom: "preserved" })]);
      const result = await promoteBaseImage(2, MAIN, 123);
      assert.deepEqual(result, { imageId: 2, previousImageId: 1, commit: MAIN, durationSeconds: 123 });
      assert.ok(BASE_IMAGE_LABEL in state.images.get(1)!.labels);
      assert.ok(BASE_IMAGE_LABEL in state.images.get(2)!.labels);
      assert.ok(BASE_IMAGE_PROMOTED_LABEL in state.images.get(2)!.labels);
      assert.equal(state.images.get(2)!.labels.custom, "preserved");
      const writeIndex = state.calls.findIndex((call) => call.startsWith("PUT "));
      assert.match(state.calls[writeIndex - 1]!, /\/commits\/main$/);
    });

    await check("refuses unavailable, wrong-commit and non-candidate images", async () => {
      const unavailable = snapshot(1);
      unavailable.status = "creating";
      const unrelated = snapshot(3);
      delete unrelated.labels[BASE_IMAGE_CANDIDATE_LABEL];
      const state = provider([unavailable, snapshot(2, OLD), unrelated]);
      for (const id of [1, 2, 3]) assert.equal(await promoteBaseImage(id, MAIN, 1), null);
      assert.ok(!state.calls.some((call) => call.startsWith("PUT ")));
    });

    await check("never promotes a next-only commit or an image whose main tip moved", async () => {
      const state = provider([snapshot(1, NEXT), snapshot(2, MAIN)]);
      assert.equal(await promoteBaseImage(1, NEXT, 1), null);
      state.main = OLD;
      assert.equal(await promoteBaseImage(2, MAIN, 1), null);
      state.githubUnavailable = true;
      assert.equal(await promoteBaseImage(2, MAIN, 1), null);
      assert.ok(!state.calls.some((call) => call.startsWith("PUT ")));
    });

    await check("an older staged image becomes live by promotion time, and label removal rolls back", async () => {
      const state = provider([snapshot(1), snapshot(5, OLD, { [BASE_IMAGE_LABEL]: "" })]);
      await promoteBaseImage(1, MAIN, 10);
      assert.equal(await resolveBaseImage(), 1);
      delete state.images.get(1)!.labels[BASE_IMAGE_LABEL];
      assert.equal(await resolveBaseImage(), 5);
      assert.equal(await promoteBaseImage(1, MAIN, 10), null, "a rollback marker prevents re-promotion");
    });

    await check("legacy live images use creation order; all pages participate in live selection", async () => {
      const state = provider([snapshot(1, OLD, { [BASE_IMAGE_LABEL]: "" }), snapshot(2, OLD, { [BASE_IMAGE_LABEL]: "" }), snapshot(3, OLD, { [BASE_IMAGE_LABEL]: "" })]);
      assert.equal(await resolveBaseImage(), 3);
      state.images.get(1)!.labels[BASE_IMAGE_PROMOTED_LABEL] = String(Date.now());
      assert.equal(await resolveBaseImage(), 1);
      assert.deepEqual((await listBaseImages(BASE_IMAGE_LABEL)).map((image) => image.id), [3, 2, 1]);
      assert.ok(state.calls.some((call) => call.includes("page=2")));
    });

    await check("pruning keeps live images, the current next candidate and two other newest candidates", async () => {
      const state = provider([snapshot(1, OLD, { [BASE_IMAGE_LABEL]: "" }), snapshot(2, NEXT), snapshot(3), snapshot(4), snapshot(5)]);
      assert.deepEqual(await pruneBaseImages(BASE_IMAGE_CANDIDATE_LABEL), [3]);
      assert.deepEqual([...state.images.keys()], [1, 2, 4, 5]);
    });

    await check("pruning rereads labels and does not delete a candidate promoted after listing", async () => {
      const state = provider([snapshot(1), snapshot(2), snapshot(3)]);
      state.next = null;
      state.beforeRead = (image) => { if (image.id === 1) image.labels[BASE_IMAGE_LABEL] = ""; };
      assert.deepEqual(await pruneBaseImages(BASE_IMAGE_CANDIDATE_LABEL), []);
      assert.ok(state.images.has(1));
    });

    await check("a missing next branch allows pruning; a GitHub outage defers it", async () => {
      const state = provider([snapshot(1), snapshot(2), snapshot(3)]);
      state.githubUnavailable = true;
      assert.deepEqual(await pruneBaseImages(BASE_IMAGE_CANDIDATE_LABEL), []);
      assert.equal(state.images.size, 3);
      state.githubUnavailable = false;
      state.next = null;
      assert.deepEqual(await pruneBaseImages(BASE_IMAGE_CANDIDATE_LABEL), [1]);
    });

    await check("GitHub's missing-ref 422 allows pruning, while another 422 preserves candidates", async () => {
      const state = provider([snapshot(1), snapshot(2), snapshot(3)]);
      state.nextError = { status: 422, message: "Validation Failed" };
      assert.deepEqual(await ansibleBranchTip("next"), { sha: null, readable: false });
      assert.deepEqual(await pruneBaseImages(BASE_IMAGE_CANDIDATE_LABEL), []);
      assert.equal(state.images.size, 3);
      state.nextError = { status: 422, message: "No commit found for SHA: next" };
      assert.deepEqual(await ansibleBranchTip("next"), { sha: null, readable: true });
      assert.deepEqual(await pruneBaseImages(BASE_IMAGE_CANDIDATE_LABEL), [1]);
    });

    await check("retiring old live images preserves two and makes legacy snapshots pruneable candidates", async () => {
      const legacy = snapshot(1, OLD, { [BASE_IMAGE_LABEL]: "", custom: "preserved" });
      delete legacy.labels[BASE_IMAGE_CANDIDATE_LABEL];
      const state = provider([legacy, snapshot(2, OLD, { [BASE_IMAGE_LABEL]: "" }), snapshot(3, MAIN, { [BASE_IMAGE_LABEL]: "" })]);
      assert.deepEqual(await retireOldBaseImages(), [1]);
      assert.ok(!(BASE_IMAGE_LABEL in state.images.get(1)!.labels));
      assert.ok(BASE_IMAGE_CANDIDATE_LABEL in state.images.get(1)!.labels);
      assert.equal(state.images.get(1)!.labels.custom, "preserved");
      assert.ok(BASE_IMAGE_LABEL in state.images.get(2)!.labels);
      assert.ok(BASE_IMAGE_LABEL in state.images.get(3)!.labels);
      assert.ok(!state.calls.some((call) => call.startsWith("DELETE ")));
    });
  } finally {
    globalThis.fetch = fetchBefore;
    for (const [key, value] of Object.entries(envBefore)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  if (failures) process.exitCode = 1;
}

void main();
