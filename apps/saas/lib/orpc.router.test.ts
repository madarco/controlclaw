import assert from "node:assert/strict";
import { test } from "node:test";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { isProcedure, os, type RouterClient } from "@orpc/server";
import { router } from "./orpc.router";

// The client proxies a function. Its own properties and both prototypes take precedence
// over router keys. `then` is also reserved by the client's Promise handling.
const reserved = new Set([
  ...Object.getOwnPropertyNames(function () {}),
  ...Object.getOwnPropertyNames(Function.prototype),
  ...Object.getOwnPropertyNames(Object.prototype),
  "then",
]);

function collisions(node: object, path: string[] = []): string[] {
  return Object.entries(node).flatMap(([key, value]) => {
    const next = [...path, key];
    return [
      ...(reserved.has(key) ? [next.join(".")] : []),
      ...(isProcedure(value) ? [] : collisions(value, next)),
    ];
  });
}

test("every registered router and procedure name is safe for the function proxy", () => {
  assert.deepEqual(collisions(router), []);
});

test("the guard catches built-ins at every depth, including router names", () => {
  const procedure = os.handler(() => null);
  for (const key of reserved) {
    assert.deepEqual(collisions({ nested: { [key]: procedure } }), [`nested.${key}`]);
    assert.deepEqual(collisions({ [key]: { safe: procedure } }), [key]);
  }
});

test("the real client reproduces bind's collision and sends bindModel to the right HTTP route", async () => {
  const requests: Request[] = [];
  const client: RouterClient<typeof router> = createORPCClient(new RPCLink({
    url: "http://localhost/api/rpc",
    fetch: async (request) => {
      requests.push(request);
      return Response.json({ json: { changeId: "test-change" } });
    },
  }));
  const input = { vmId: "test-vm", credentialId: "test-credential", model: "openai-codex/gpt-5.6-sol", role: "primary" as const };
  const llmNode = client.llm as unknown as (...args: unknown[]) => Promise<unknown>;
  assert.equal(llmNode.bind, Function.prototype.bind);
  const bound = llmNode.bind(input);
  assert.equal(typeof bound, "function");
  assert.equal(requests.length, 0);
  // React treats a function passed to setTracking as an updater and invokes it.
  await bound(null);
  assert.equal(requests[0].url, "http://localhost/api/rpc/llm");

  assert.deepEqual(await client.llm.bindModel(input), { changeId: "test-change" });
  assert.equal(requests[1].url, "http://localhost/api/rpc/llm/bindModel");
  assert.deepEqual(await requests[1].json(), { json: input });
});
