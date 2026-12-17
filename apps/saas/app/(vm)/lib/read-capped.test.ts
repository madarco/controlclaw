import test from "node:test";
import assert from "node:assert/strict";
import { readCapped } from "./read-capped";

/** A body that counts how many chunks were pulled from it. */
function streamed(chunks: number, size: number, headers: Record<string, string> = {}) {
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled === chunks) return controller.close();
      pulled++;
      controller.enqueue(new Uint8Array(size));
    },
  });
  return { res: new Response(body, { headers }), pulled: () => pulled };
}

test("a body under the cap is read whole", async () => {
  const { res } = streamed(3, 100);
  assert.equal((await readCapped(res, 1000))?.length, 300);
});

test("a declared length over the cap is refused before any of it is read", async () => {
  const { res, pulled } = streamed(10, 100, { "content-length": "1000" });
  assert.equal(await readCapped(res, 500), null);
  assert.ok(pulled() <= 1);
});

test("a body that runs past the cap while streaming is cut off", async () => {
  const { res, pulled } = streamed(100, 100);
  assert.equal(await readCapped(res, 250), null);
  assert.ok(pulled() < 10);
});
