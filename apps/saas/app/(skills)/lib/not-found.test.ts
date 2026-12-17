import assert from "node:assert/strict";
import { test } from "node:test";
import { ORPCError } from "@orpc/server";
import { notFoundAsNull } from "./not-found";

test("only not-found becomes the not-found page; any other error stays an error", () => {
  assert.equal(notFoundAsNull(new ORPCError("NOT_FOUND")), null);
  for (const error of [new Error("connection refused"), new ORPCError("FORBIDDEN"), new ORPCError("INTERNAL_SERVER_ERROR"), "a string"]) assert.throws(() => notFoundAsNull(error), (thrown) => thrown === error);
});
