/**
 * The agents' Apps rules tools (docs/plans/connector-inspection.md): a block reuses the agent's rule
 * for the same calls, an agent owns at most 10, a change the firewall did not apply is an error, and
 * the dialog refuses "some agents" with none picked. No database, no firewall.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyAppChange, SEEDED_APP_RULE, type AppRule, type AppRulesChange } from "@controlclaw/console-ui/lib/agent/apps-rules-schema";
import { agentTools, APP_RULES_PER_AGENT } from "./app-rules.tools";
import { ruleOf } from "../components/AppRules";

const block = agentTools.find((t) => t.name === "app_rules_block_for_agent")!;
const set = agentTools.find((t) => t.name === "app_rules_set_for_agent")!;
const opts = { memberRole: "owner" as const, organizationId: "o" };
const scope = { vmId: "vm-a", name: "No deletes", service: "github", connectionId: null, match: { kind: "operation" as const, operations: ["destructive" as const] } };

/** A firewall in memory: applies what it is sent, or answers with `status`. */
function firewall(rules: AppRule[], status = "applied") {
  const sent: AppRulesChange[] = [];
  let state = rules;
  const client = {
    appRules: {
      get: async () => ({ rules: state }),
      change: async ({ change }: { change: AppRulesChange }) => {
        sent.push(change);
        if (status === "applied") state = applyAppChange(state, change);
        return { changeId: `c${sent.length}` };
      },
      status: async () => ({ status, ok: status === "applied" ? true : status === "failed" ? false : null, message: status === "failed" ? "no" : null }),
      cancel: async () => ({ changeId: "x" }),
    },
  };
  return { client: client as never, sent, rules: () => state };
}

test("a block for calls the agent already has a rule for reuses it: made a block, moved first", async () => {
  const own: AppRule = { ...SEEDED_APP_RULE, id: "mine", name: "mine", agents: ["vm-a"], service: "github", match: scope.match, then: "ask" };
  const fw = firewall([SEEDED_APP_RULE, own]);
  const out = (await block.call(fw.client, block.input.parse(scope) as never, opts)) as { reused?: string };
  assert.equal(out.reused, "mine");
  assert.deepEqual(fw.sent.map((c) => c.op), ["put", "move"]);
  assert.deepEqual(fw.rules().map((r) => [r.id, r.then]), [["mine", "block"], [SEEDED_APP_RULE.id, "ask"]]);
  // Again: nothing to do, nothing sent.
  const again = (await block.call(fw.client, block.input.parse(scope) as never, opts)) as { unchanged?: boolean };
  assert.equal(again.unchanged, true);
  assert.equal(fw.sent.length, 2);
});

test("an agent owns at most 10 rules", async () => {
  const many = Array.from({ length: APP_RULES_PER_AGENT }, (_, i): AppRule => ({ ...SEEDED_APP_RULE, id: `r${i}`, name: `r${i}`, agents: ["vm-a"], service: "notion", match: { kind: "actions", actions: [`notion.a${i}`] }, then: "block" }));
  const fw = firewall(many);
  await assert.rejects(block.call(fw.client, block.input.parse(scope) as never, opts), /already has 10/);
  await assert.rejects(set.call(fw.client, set.input.parse({ ...scope, then: "allow" }) as never, opts), /already has 10/);
  assert.equal(fw.sent.length, 0);
});

test("a block the firewall did not apply is an error, not done", async () => {
  await assert.rejects(block.call(firewall([], "failed").client, block.input.parse(scope) as never, opts), /no/);
  await assert.rejects(block.call(firewall([], "awaiting_code").client, block.input.parse(scope) as never, opts), /code/);
});

test("allow or ask for calls the agent already has a rule for is refused", async () => {
  const own: AppRule = { ...SEEDED_APP_RULE, id: "mine", name: "mine", agents: ["vm-a"], service: "github", match: scope.match, then: "block" };
  await assert.rejects(set.call(firewall([own]).client, set.input.parse({ ...scope, then: "allow" }) as never, opts), /already has a rule for these calls/);
});

test("the dialog refuses Some agents with none picked", () => {
  const draft = { name: "x", service: "", connectionId: "", kind: "any" as const, actions: [], pattern: "", tools: [] as string[], toolPattern: "", sentence: "", operations: [], method: "", path: "", agents: [] as string[], then: "block" as const, enabled: true };
  assert.equal(ruleOf(draft, "x"), "Pick at least one agent.");
  assert.equal(typeof ruleOf({ ...draft, agents: null }, "x"), "object");
});

test("the dialog: an MCP server's tools, and an optional sentence", () => {
  const draft = { name: "No deletes", service: "mcp:mcp.example.com", connectionId: "", kind: "tools" as const, actions: [], pattern: "", tools: ["delete_doc"], toolPattern: "wipe_*", sentence: "  Only   test docs ", operations: [], method: "", path: "", agents: null, then: "block" as const, enabled: true };
  assert.deepEqual(ruleOf(draft, "x"), { id: "x", name: "No deletes", enabled: true, agents: [], service: "mcp:mcp.example.com", connectionId: null, match: { kind: "tools", tools: ["delete_doc", "wipe_*"] }, then: "block", sentence: "Only test docs" });
  assert.match(String(ruleOf({ ...draft, service: "github" }, "x")), /MCP server’s/);
  assert.match(String(ruleOf({ ...draft, tools: [], toolPattern: "" }, "x")), /at least one tool/);
  assert.equal((ruleOf({ ...draft, sentence: "" }, "x") as { sentence?: string }).sentence, undefined);
});
