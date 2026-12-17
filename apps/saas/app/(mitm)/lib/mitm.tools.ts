import { PUBLIC, catalogTool, emptyInput, project, CONSOLE } from "@/lib/tools/catalog-tool";
import { firewallCommandInputSchema } from "@/app/(mitm)/lib/firewall.schema";
import {
  createEgressRuleInputSchema,
  updateEgressRuleInputSchema,
  deleteEgressRuleInputSchema,
  cycleEgressRuleEffectInputSchema,
} from "@/app/(mitm)/lib/egress.schema";
import {
  addAiFalseAlarmInputSchema,
  AI_CATEGORY_LABEL,
  removeAiFalseAlarmInputSchema,
  updateEgressAiInstructionsInputSchema,
  updateEgressAiSettingsInputSchema,
} from "@/app/(mitm)/lib/egress-ai.schema";
import {
  connectExitInputSchema,
  updateExitSettingsInputSchema,
} from "@/app/(mitm)/lib/exit.schema";

export const tools = [
  catalogTool({
    name: "firewall_status",
    surfaces: PUBLIC,
    description: "Firewall status. Returns metadata only.",
    input: emptyInput,
    permission: "manageFirewall",
    readOnly: true,
    call: (client, input, options) => client.firewall.get(undefined, options),
    select: (result) =>
      project(
        result,
        "id name displayName status state vmId createdAt updatedAt box exists reachable proxy serviceStatus lastSeenAt canManage canTearDown securedAgents pendingCommand action server powerState pending recent openChange changeId kind attemptsLeft expiresAt tofu stuck",
      ),
  }),
  catalogTool({
    name: "firewall_command",
    surfaces: PUBLIC,
    description:
      "Start, stop or restart the organization's firewall. While it is stopped or restarting, no agent can reach the internet, receive messages or send them. Call without confirm first, tell the person, then call with confirm: true. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: firewallCommandInputSchema,
    permission: "manageFirewall",
    readOnly: false,
    confirm: async (_client, input) => ({
      effect:
        input.action === "start"
          ? "Starts the firewall. Agents get their internet and channels back once it is up."
          : input.action === "stop"
            ? "Stops the firewall. Until someone starts it again, no agent can reach the internet, receive messages or send them."
            : "Restarts the firewall. For a minute or two no agent can reach the internet, receive messages or send them.",
    }),
    call: (client, input, options) => client.firewall.command(input, options),
  }),
  catalogTool({
    name: "firewall_tear_down",
    surfaces: PUBLIC,
    description:
      "Delete the organization's firewall server. Owners only. Its settings and keys on the box are lost, and no agent can reach the internet or its channels until a new firewall is built. Call without confirm first, tell the person, then call with confirm: true. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: emptyInput,
    permission: "manageOrganization",
    readOnly: false,
    confirm: async () => ({
      effect: "Deletes the firewall server. What it holds (channel tokens, website logins, keys, its logs) is lost, and every agent is cut off from the internet and its channels until a new firewall is built and set up again.",
      cost: "Its monthly charge stops.",
    }),
    call: (client, input, options) => client.firewall.tearDown(undefined, options),
  }),
  catalogTool({
    name: "egress_create_rule",
    surfaces: PUBLIC,
    description:
      "Egress create rule. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: createEgressRuleInputSchema,
    permission: "manageEgressRules",
    readOnly: false,
    call: (client, input, options) => client.egress.createEgressRule(input, options),
  }),
  catalogTool({
    name: "egress_update_rule",
    surfaces: PUBLIC,
    description:
      "Egress update rule. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: updateEgressRuleInputSchema,
    permission: "manageEgressRules",
    readOnly: false,
    call: (client, input, options) => client.egress.updateEgressRule(input, options),
  }),
  catalogTool({
    name: "egress_delete_rule",
    surfaces: PUBLIC,
    description:
      "Egress delete rule. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: deleteEgressRuleInputSchema,
    permission: "manageEgressRules",
    readOnly: false,
    call: (client, input, options) => client.egress.deleteEgressRule(input, options),
  }),
  catalogTool({
    name: "egress_cycle_rule",
    surfaces: PUBLIC,
    description:
      "Egress cycle rule. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: cycleEgressRuleEffectInputSchema,
    permission: "manageEgressRules",
    readOnly: false,
    call: (client, input, options) =>
      client.egress.cycleEgressRuleEffect(input, options),
  }),
  catalogTool({
    name: "egress_list_rules",
    surfaces: PUBLIC,
    description:
      "Egress list rules. Returns metadata only. A rule with `managed` (its provider or channel, e.g. `anthropic`, `telegram`) was added by ControlClaw because that model provider or channel is set up: it comes first, can't be changed or deleted, and goes when the provider or channel is removed.",
    input: emptyInput,
    permission: "manageEgressRules",
    readOnly: true,
    call: (client, input, options) => client.egress.listEgressRules(undefined, options),
    select: (result) =>
      project(
        result,
        "id name displayName status state vmId createdAt updatedAt matchDomain matchPath matchMethod matchPort effect exit exitCountry priority enabled aiReview aiPolicy managed",
      ),
  }),
  catalogTool({
    name: "egress_ai_settings",
    surfaces: PUBLIC,
    description:
      "The firewall's AI settings. enabled is the AI Firewall (the per-request check on website rules marked AI review, AI approval on Ask rules, and the Messages rules' AI); logReviewEnabled is AI Log Review, with who is emailed about findings (logReviewNotify, logReviewNotifyUserIds) and from which severity. members lists the people that can be picked for logReviewNotify = members (userId and name). Returns metadata only.",
    input: emptyInput,
    permission: "manageEgressRules",
    readOnly: true,
    call: (client, input, options) =>
      client.egress.getEgressAiSettings(undefined, options),
    select: (result) =>
      project(
        result,
        "settings credentials members userId hasFirewall lastScan historyAvailable splitSupported id name label provider status at enabled logReviewEnabled logReviewNotify logReviewNotifyUserIds logReviewNotifyMinSeverity credentialId model dailyCallCap scanIntervalHours autoApprovePerHour requestInstructions reviewInstructions",
      ),
  }),
  catalogTool({
    name: "egress_update_ai_settings",
    surfaces: PUBLIC,
    description:
      "Change the firewall's AI settings (read egress_ai_settings first). enabled is the AI Firewall; logReviewEnabled is AI Log Review. The logReview fields are optional and keep their saved value when left out; logReviewNotifyUserIds takes userIds from egress_ai_settings members, and if none of them is still a member, findings go to owners and admins. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: updateEgressAiSettingsInputSchema,
    permission: "manageEgressRules",
    readOnly: false,
    call: (client, input, options) =>
      client.egress.updateEgressAiSettings(input, options),
  }),
  catalogTool({
    name: "egress_ai_instructions",
    surfaces: PUBLIC,
    description:
      "The owner's instructions for the firewall's AI: requestInstructions (the per-request check on rules with AI review) and reviewInstructions (the every-minute review, the scan and the finding explanation), plus the fixed questions they are added to. Null means none.",
    input: emptyInput,
    permission: "manageEgressRules",
    readOnly: true,
    call: (client, input, options) =>
      client.egress.getEgressAiSettings(undefined, options),
    select: (result) =>
      project(
        { ...result.settings, questions: result.questions },
        "requestInstructions reviewInstructions questions request review",
      ),
  }),
  catalogTool({
    name: "egress_update_ai_instructions",
    surfaces: PUBLIC,
    description:
      "Change the owner's instructions for the firewall's AI (up to 2000 characters each; null or empty clears one; a field left out is unchanged). They steer the AI's judgement only and never change what it is shown. No confirmation code is needed. Confirm the exact text with the human before calling.",
    input: updateEgressAiInstructionsInputSchema,
    permission: "manageEgressRules",
    readOnly: false,
    consequential: true,
    call: (client, input, options) =>
      client.egress.updateEgressAiInstructions(input, options),
    select: (result) =>
      project(result.settings, "requestInstructions reviewInstructions"),
  }),
  catalogTool({
    name: "egress_scan",
    surfaces: PUBLIC,
    description:
      "Egress scan. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: emptyInput,
    permission: "manageEgressRules",
    readOnly: false,
    call: (client, input, options) => client.egress.scanEgressNow(undefined, options),
  }),
  catalogTool({
    name: "ai_false_alarms",
    surfaces: PUBLIC,
    description:
      "AI Log Review's false alarms: findings a person marked as expected, each a host and a kind of problem (category) on one agent (vmId) or every agent (vmId null), with who marked it and an optional note. The firewall passes them to the review as a hint, never as an exclusion. max is how many there can be.",
    input: emptyInput,
    permission: "viewActivity",
    readOnly: true,
    call: (client, input, options) => client.egress.listAiFalseAlarms(undefined, options),
    select: (result) => project(result, "falseAlarms max id host category vmId agentName note createdAt createdBy"),
  }),
  catalogTool({
    name: "ai_false_alarm_add",
    surfaces: PUBLIC,
    description:
      "Mark an AI Log Review finding as a false alarm: its host and category, for one agent (vmId) or every agent (vmId null). The open findings it covers are closed, and the review is told this host and category are expected, so a repeat is less likely; it can still flag them. No confirmation code is needed. Confirm the host, category and agent with the human before calling.",
    input: addAiFalseAlarmInputSchema,
    permission: "manageEgressRules",
    readOnly: false,
    consequential: true,
    agent: {
      target: "vmId",
      self: "request",
      peer: "request",
      what: "Mark a host and kind of AI Log Review finding as a false alarm, so the review treats it as expected",
      title: (input, target) => `False alarm: ${AI_CATEGORY_LABEL[input.category]} on ${input.host}, for ${target}`,
    },
    call: (client, input, options) => client.egress.addAiFalseAlarm(input, options),
    select: (result) => project(result, "id dismissed"),
  }),
  catalogTool({
    name: "ai_false_alarm_remove",
    surfaces: PUBLIC,
    description:
      "Remove a false alarm (id from ai_false_alarms). The review judges that host and category as before, and the findings it had closed show as open again.",
    input: removeAiFalseAlarmInputSchema,
    permission: "manageEgressRules",
    readOnly: false,
    agent: {
      target: "vmId",
      self: "direct",
      what: "Remove one of your own false alarms (id from ai_false_alarms), so AI Log Review judges that host as before",
      title: (input, target) => `Remove false alarm ${input.id} for ${target}`,
    },
    call: (client, input, options) => client.egress.removeAiFalseAlarm(input, options),
    select: (result) => project(result, "id restored"),
  }),
  catalogTool({
    name: "exit_status",
    surfaces: PUBLIC,
    description: "Exit status. Returns metadata only.",
    input: emptyInput,
    permission: "manageFirewall",
    readOnly: true,
    call: (client, input, options) => client.exit.getExit(undefined, options),
    select: (result) =>
      project(
        result,
        "id name displayName status state vmId createdAt updatedAt configured provider providerName sticky country state capBytes ruleCount hasFirewall usage month bytesIn bytesOut pending recent openChange changeId kind attemptsLeft expiresAt tofu stuck",
      ),
  }),
  catalogTool({
    name: "exit_connect",
    surfaces: CONSOLE,
    description:
      "Exit.connectexit. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: connectExitInputSchema,
    permission: "manageFirewall",
    readOnly: false,
    call: (client, input, options) => client.exit.connectExit(input, options),
  }),
  catalogTool({
    name: "exit_update",
    surfaces: PUBLIC,
    description:
      "Exit update. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: updateExitSettingsInputSchema,
    permission: "manageFirewall",
    readOnly: false,
    call: (client, input, options) => client.exit.updateExitSettings(input, options),
  }),
  catalogTool({
    name: "exit_remove",
    surfaces: PUBLIC,
    description:
      "Exit.removeexit. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: emptyInput,
    permission: "manageFirewall",
    readOnly: false,
    confirm: async () => ({ effect: "Removes the exit relay. Rules that sent traffic through it no longer can, and its password is deleted from the firewall; connecting it again means typing the password in the console." }),
    call: (client, input, options) => client.exit.removeExit(undefined, options),
  }),

];
