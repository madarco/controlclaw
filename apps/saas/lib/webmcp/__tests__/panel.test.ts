import assert from "node:assert/strict";
import { test } from "node:test";
import { groupTools, toolArea, toolDescriptor, toolIsReadOnly } from "../panel";

test("descriptor export strips runtime objects and parses Chrome's serialized schema", () => {
  const circular = { window: {} };
  circular.window = circular;
  const tool = {
    name: "agents_list",
    description: "Read agents",
    inputSchema: '{"type":"object"}',
    window: circular,
    execute() {
      throw new Error("must not run");
    },
    permission: "private",
    annotations: {
      readOnlyHint: true,
      consequentialHint: false,
      untrustedContentHint: true,
      secret: "private",
    },
  };
  assert.deepEqual(JSON.parse(JSON.stringify(toolDescriptor(tool))), {
    name: "agents_list",
    description: "Read agents",
    inputSchema: { type: "object" },
    annotations: {
      readOnlyHint: true,
      consequentialHint: false,
      untrustedContentHint: true,
    },
  });
  assert.equal(
    toolDescriptor({ ...tool, inputSchema: "invalid" }).inputSchema,
    "invalid",
  );
});

test("search matches descriptions and multiword areas; ambiguous hints stay consequential", () => {
  const tools = [
    { name: "web_search_status", description: "Read provider" },
    { name: "agents_list", description: "List bots" },
  ];
  assert.equal(toolArea("kill_switch_status"), "Kill switch");
  assert.deepEqual(groupTools(tools, " WEB SEARCH "), [
    ["Web search", [tools[0]]],
  ]);
  assert.deepEqual(groupTools(tools, "BOTS"), [["Agents", [tools[1]]]]);
  assert.deepEqual(groupTools(tools, "missing"), []);
  assert.equal(toolIsReadOnly(tools[0]), false);
  assert.equal(
    toolIsReadOnly({
      ...tools[0],
      annotations: { readOnlyHint: true, consequentialHint: true },
    }),
    false,
  );
});
