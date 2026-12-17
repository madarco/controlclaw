import { PUBLIC, catalogTool, emptyInput, project } from "@/lib/tools/catalog-tool";
import {
  createSecurityRuleInputSchema,
  updateSecurityRuleInputSchema,
  deleteSecurityRuleInputSchema,
  cycleSecurityRuleEffectInputSchema,
} from "@/app/(security)/lib/security.schema";
import { ruleActivityInputSchema } from "@/app/(security)/lib/rule-metrics.schema";

export const tools = [
  catalogTool({
    name: "security_list_rules",
    surfaces: PUBLIC,
    description: "List the Auto approve rules: the rules that answer agents' permission requests (allow, ask or block), in the order they are read (the first that matches decides). Where the firewall keeps them, they are read from it, and this fails while it does not answer. Returns metadata only.",
    input: emptyInput,
    permission: "manageSecurityRules",
    readOnly: true,
    call: (client, input, options) =>
      client.security.listSecurityRules(undefined, options),
    select: (result) =>
      project(
        result,
        "id name displayName status state vmId createdAt updatedAt description condDisplay enabled priority kinds titleLike titleMatch effect",
      ),
  }),
  catalogTool({
    name: "security_create_rule",
    surfaces: PUBLIC,
    description:
      "Create an Auto approve rule (answers agents' permission requests). If the result has status awaiting_code, the change lets more through and waits for the code the firewall sent the person: ask them for it, then change_confirm with area auto and the changeId (change_status with area auto says where it is). Tightening applies at once. Where the firewall keeps the rules, priority is the position in its list (0 is first; the default puts it last).",
    input: createSecurityRuleInputSchema,
    permission: "manageSecurityRules",
    readOnly: false,
    call: (client, input, options) => client.security.createSecurityRule(input, options),
  }),
  catalogTool({
    name: "security_update_rule",
    surfaces: PUBLIC,
    description:
      "Update an Auto approve rule (answers agents' permission requests). If the result has status awaiting_code, the change lets more through and waits for the code the firewall sent the person: ask them for it, then change_confirm with area auto and the changeId (change_status with area auto says where it is). Tightening applies at once. Where the firewall keeps the rules, priority is the position in its list: change it on its own, as a move.",
    input: updateSecurityRuleInputSchema,
    permission: "manageSecurityRules",
    readOnly: false,
    call: (client, input, options) => client.security.updateSecurityRule(input, options),
  }),
  catalogTool({
    name: "security_delete_rule",
    surfaces: PUBLIC,
    description:
      "Delete an Auto approve rule (answers agents' permission requests). If the result has status awaiting_code, the change lets more through and waits for the code the firewall sent the person: ask them for it, then change_confirm with area auto and the changeId (change_status with area auto says where it is). Tightening applies at once.",
    input: deleteSecurityRuleInputSchema,
    permission: "manageSecurityRules",
    readOnly: false,
    call: (client, input, options) => client.security.deleteSecurityRule(input, options),
  }),
  catalogTool({
    name: "security_cycle_rule",
    surfaces: PUBLIC,
    description:
      "Cycle the action (allow, ask, block) of an Auto approve rule (answers agents' permission requests). If the result has status awaiting_code, the change lets more through and waits for the code the firewall sent the person: ask them for it, then change_confirm with area auto and the changeId (change_status with area auto says where it is). Tightening applies at once.",
    input: cycleSecurityRuleEffectInputSchema,
    permission: "manageSecurityRules",
    readOnly: false,
    call: (client, input, options) =>
      client.security.cycleSecurityRuleEffect(input, options),
  }),

  catalogTool({
    name: "security_counts",
    surfaces: PUBLIC,
    description: "How many requests each auto-approve rule answered in the last 7 days, keyed by the rule's name (as on the Security rules page).",
    input: emptyInput,
    permission: "manageSecurityRules",
    readOnly: true,
    call: (client, _input, options) => client.security.counts(undefined, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "security_rule_activity",
    surfaces: PUBLIC,
    description:
      "What each Security rule (Messages, Email, Websites, Integrations, Auto approve) matched over 24h, 7d or 30d: per rule its type, id, name, counts by outcome (allowed, asked, held, blocked, recorded) and when it last matched, and the same for what no rule matched (\"Every other site\" and so on). Counts and names only, never a message or a request.",
    input: ruleActivityInputSchema,
    permission: "manageSecurityRules",
    readOnly: true,
    call: (client, input, options) => client.ruleMetrics.list(input, options),
    select: (r) => r,
  }),
];
