import { PUBLIC, catalogTool, consolePage, emptyInput, project } from "@/lib/tools/catalog-tool";
import { contentChangeInput, contentTryInput } from "./content-rules.schema";

/**
 * Content rules (Messages on the Security rules page; docs/features/content-rules.md) as tools.
 * Every change needs the firewall's code (owner rule): the change tool returns a changeId, the code
 * is passed on with change_confirm (area "content"), and with "codes in the console only" on that
 * tool is not offered at all.
 */
export const tools = [
  catalogTool({
    name: "content_rules_get",
    surfaces: PUBLIC,
    description:
      "The organization's content rules as the firewall holds them: each rule's name, direction, channels, words, detectors, the sentence the firewall's AI judges, its action (block, hold for approval, or only record) and whether it is on; the always-on rules; how many messages are held; and which AI judges the sentences.",
    input: emptyInput,
    permission: "manageSecurityRules",
    readOnly: true,
    call: (client, _input, options) => client.contentRules.get(undefined, options),
    select: (r) =>
      project(r, "rules id name direction channels patterns detectors policy action reason enabled unreadable core held ai pinned current provider model allowed matches aiOn"),
  }),
  catalogTool({
    name: "content_rules_counts",
    surfaces: PUBLIC,
    description: "How many messages each content rule matched in the last 7 days, by rule id. Never the messages.",
    input: emptyInput,
    permission: "manageSecurityRules",
    readOnly: true,
    call: (client, _input, options) => client.contentRules.counts(undefined, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "content_rules_change",
    surfaces: PUBLIC,
    description:
      'Add or change a content rule (op "put" with the whole rule), delete one (op "delete" with its id), or accept the AI review\'s current model for the sentences (op "ai"). Every change needs the confirmation code the firewall sends the person: poll change_status with area "content", ask the person for the code, then change_confirm.',
    input: contentChangeInput,
    permission: "manageSecurityRules",
    readOnly: false,
    call: (client, input, options) => client.contentRules.change(input, options),
  }),
  catalogTool({
    name: "content_rules_try",
    surfaces: PUBLIC,
    description:
      "Try a message against the content rules (and a draft rule, if given) without sending it: which rule would act, and what the AI said. The firewall judges it; the message is not kept or returned. It uses the AI review's tokens.",
    input: contentTryInput,
    permission: "manageSecurityRules",
    // Changes nothing, but asks the firewall and spends the AI review's tokens: not for a read-only connection.
    readOnly: false,
    call: (client, input, options) => client.contentRules.try(input, options),
    select: (r) => project(r, "rule hits id name action by asked probabilities failed"),
  }),
  catalogTool({
    name: "content_rules_page",
    surfaces: PUBLIC,
    description: "The console page where the person sees the content rules, what was held, and the record of matches.",
    input: emptyInput,
    permission: "manageSecurityRules",
    readOnly: true,
    call: async () => consolePage("/dashboard/security", "Messages on the Security rules page: the rules, what is held, and the record."),
    select: (r) => r,
  }),
];
