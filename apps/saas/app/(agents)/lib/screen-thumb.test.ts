import test from "node:test";
import assert from "node:assert/strict";
import { ScreenThumbCache, type ScreenThumbView } from "./screen-thumb";

const ok = (n: number): ScreenThumbView => ({ state: "ok", src: `data:image/jpeg;base64,${n}`, capturedAt: null });

test("the newest picture is kept for 30 s, then read again", async () => {
  let t = 0;
  let reads = 0;
  const cache = new ScreenThumbCache(30_000, 10, () => t);
  const read = async () => ok(++reads);
  assert.deepEqual(await cache.get("a", read), ok(1));
  t = 29_999;
  assert.deepEqual(await cache.get("a", read), ok(1));
  t = 30_000;
  assert.deepEqual(await cache.get("a", read), ok(2));
  assert.equal(reads, 2);
});

test("people asking for one agent at once share one read", async () => {
  let reads = 0;
  let release: (v: ScreenThumbView) => void = () => {};
  const cache = new ScreenThumbCache();
  const read = () => {
    reads++;
    return new Promise<ScreenThumbView>((r) => (release = r));
  };
  const p = Promise.all([cache.get("a", read), cache.get("a", read)]);
  release(ok(1));
  const [x, y] = await p;
  assert.equal(reads, 1);
  assert.equal(x, y);
});

test("the cache holds at most `max` agents, dropping the oldest", async () => {
  let reads = 0;
  const cache = new ScreenThumbCache(30_000, 2);
  const read = async () => ok(++reads);
  await cache.get("a", read);
  await cache.get("b", read);
  await cache.get("c", read);
  await cache.get("b", read);
  assert.equal(reads, 3);
  await cache.get("a", read);
  assert.equal(reads, 4);
});

test("a failed read is not kept", async () => {
  let reads = 0;
  const cache = new ScreenThumbCache();
  await cache.get("a", async () => (reads++, { state: "error" }));
  await cache.get("a", async () => (reads++, ok(1)));
  assert.equal(reads, 2);
});

test("expired pictures of other agents are dropped on any read", async () => {
  let t = 0;
  const cache = new ScreenThumbCache(15_000, 10, () => t);
  await cache.get("a", async () => ok(1));
  t = 15_000;
  await cache.get("b", async () => ok(2));
  assert.equal((cache as unknown as { entries: Map<string, unknown> }).entries.has("a"), false);
  assert.equal((cache as unknown as { entries: Map<string, unknown> }).entries.has("b"), true);
});

test("a stopped agent's picture is forgotten at once", async () => {
  let reads = 0;
  const cache = new ScreenThumbCache();
  await cache.get("a", async () => ok(++reads));
  cache.drop("a");
  await cache.get("a", async () => ok(++reads));
  assert.equal(reads, 2);
});
