import { PUBLIC, catalogTool, emptyInput, scrubCodes } from "@/lib/tools/catalog-tool";
import { z } from "zod";
import { oidcCheckSchema, registerWebhookSchema, retargetWebhookSchema, reverifyWebhookSchema, setWebhookEnabledSchema, webhookIdSchema } from "./webhooks.schema";

/**
 * OIDC checks only. An HMAC check makes a secret the provider must be given, and it exists only in
 * the answer to the console's own call: through a tool it would reach the model provider, or be
 * lost. A webhook checked by HMAC is registered, or re-checked, in the console.
 */
const oidcChecks = z.array(oidcCheckSchema).min(1).describe("How the firewall checks each delivery: OIDC (issuer and audience). An HMAC check is set up in the console, where its secret is shown once.");

/**
 * Inbound webhooks (docs/features/webhooks.md). Registering or retargeting one needs the firewall's
 * code (change_confirm, area "webhooks"). Only OIDC checks: an HMAC check's secret is shown once, in
 * the console, never in a tool's answer.
 */
export const tools = [
  catalogTool({
    name: "webhooks_list",
    surfaces: PUBLIC,
    description: "The organization's inbound webhooks: name, URL, the agent and port each delivers to, its checks, whether it is on, and recent deliveries. Never a secret.",
    input: emptyInput,
    permission: "viewAgents",
    readOnly: true,
    call: (client, _input, options) => client.webhooks.listWebhooks(undefined, options),
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "webhooks_register",
    surfaces: PUBLIC,
    description:
      'Register an inbound webhook: a URL another service calls, checked by the firewall with OIDC (Google Pub/Sub and others that sign with an identity token) and delivered to an agent\'s port and path. The firewall sends the person a code: change_status with area "webhooks", then change_confirm. A webhook checked by HMAC is registered in the console, where its secret is shown once.',
    input: registerWebhookSchema.extend({ checks: oidcChecks }),
    permission: "manageFirewall",
    readOnly: false,
    agent: { target: "targetVmId", self: "request", codeArea: "webhooks", what: "Register an inbound webhook that delivers to you (another service calls its URL; the firewall checks each delivery)", title: (i, t) => `Webhook "${i.name}" to ${t}` },
    call: (client, input, options) => client.webhooks.registerWebhook(input, options),
  }),
  catalogTool({
    name: "webhooks_retarget",
    surfaces: PUBLIC,
    description: 'Deliver a webhook to another agent, port or path. Needs the firewall\'s code: area "webhooks".',
    input: retargetWebhookSchema,
    permission: "manageFirewall",
    readOnly: false,
    call: (client, input, options) => client.webhooks.retargetWebhook(input, options),
  }),
  catalogTool({
    name: "webhooks_reverify",
    surfaces: PUBLIC,
    description: 'Change how a webhook\'s deliveries are checked, to OIDC. Needs the firewall\'s code: area "webhooks". Moving to HMAC is done in the console, where the new secret is shown once.',
    input: reverifyWebhookSchema.extend({ checks: oidcChecks }),
    permission: "manageFirewall",
    readOnly: false,
    call: (client, input, options) => client.webhooks.reverifyWebhook(input, options),
  }),
  catalogTool({
    name: "webhooks_set_enabled",
    surfaces: PUBLIC,
    description: "Turn a webhook on or off. Off, the firewall refuses its deliveries.",
    input: setWebhookEnabledSchema,
    permission: "manageFirewall",
    readOnly: false,
    confirm: async (_client, input) => (input.enabled ? null : { effect: "Turns the webhook off: the firewall refuses its deliveries, and the agent stops hearing from that service until it is turned on again." }),
    call: (client, input, options) => client.webhooks.setWebhookEnabled(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "webhooks_revoke",
    surfaces: PUBLIC,
    description: "Delete a webhook: its URL stops working for good.",
    input: webhookIdSchema,
    permission: "manageFirewall",
    readOnly: false,
    confirm: async () => ({ effect: "Deletes the webhook. Its URL stops working for good, and the service calling it gets refusals; a new one has a new URL." }),
    call: (client, input, options) => client.webhooks.revokeWebhook(input, options),
  }),
];
