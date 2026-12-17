import { z } from "zod";
import { chargeDay, chargeSentence } from "@/lib/billing/words";
import { PUBLIC, catalogTool, consolePage, emptyInput, scrubCodes } from "@/lib/tools/catalog-tool";
import { BRAIN_MODEL_LABEL } from "./brain-models";
import { brainCaptureInput, brainModelInput, brainClientChangeInput, brainClientRemoveInput, brainCommandInput, brainConnectInput, brainCreateInput, brainDeleteInput, brainDisconnectInput, brainOverviewInput } from "./brain.schema";

/**
 * The organization's brain (docs/features/brain.md): one shared memory the agents search and save
 * to. Giving an agent the brain needs the firewall's code (change_confirm, area "brain"). What is in
 * the brain stays on its page, never in a tool's answer.
 */
export const tools = [
  catalogTool({
    name: "brain_get",
    surfaces: PUBLIC,
    description: "The organization's brain: whether there is one, its size and state, its version, and which agents use it (read and write, or read only). Never what is in it.",
    input: emptyInput,
    permission: "viewAgents",
    readOnly: true,
    call: (client, _input, options) => client.brain.get(undefined, options),
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "brain_overview",
    surfaces: PUBLIC,
    description: "The brain's Overview: pages, searches and saves by day, its nightly runs and what they cost in AI calls.",
    input: brainOverviewInput,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.brain.overview(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "brain_open_pages",
    surfaces: PUBLIC,
    description:
      "A one-time link that opens the brain's own pages in a browser: Pages (read and correct what is in the brain), Lately, Ask, Import and Export. The person opens it; the pages are served by the brain, and what they show never reaches this tool. Owners and admins.",
    input: emptyInput,
    permission: "manageAgents",
    readOnly: false,
    call: (client, _input, options) => client.brain.openPages(undefined, options),
  }),
  catalogTool({
    name: "brain_create",
    surfaces: PUBLIC,
    description:
      "Create the organization's brain on a machine of its own next to the firewall (small, standard or large; the plan decides which sizes). It adds the brain ($5 a month on Solo, $10 on Team) and its server to the monthly bill. The 14-day free trial does not include it: during the trial, creating it ends the trial now and charges the card on file today for the Solo plan, the agent and the brain, and it is refused unless endTrial is true. Call without confirm first: the answer gives the exact amount.",
    input: brainCreateInput,
    permission: "manageAgents",
    readOnly: false,
    confirm: async (client, input, options) => {
      const view = await client.brain.get(undefined, options);
      const created = `Creates the organization's brain, ${input.size} size, on a machine of its own next to the firewall.`;
      const tokens = "Its nightly run uses the plan's included AI tokens: about 15 cents a night for a brain of a thousand pages.";
      if (!view.trial) return { effect: created, cost: `The brain and its server are added to the monthly bill. ${tokens}` };
      const charge = await client.brain.trialCharge({ size: input.size }, options);
      const today = charge ? chargeSentence(charge) : "the first month";
      const next = charge?.nextChargeAt ? ` The next charge is on ${chargeDay(charge.nextChargeAt)}.` : "";
      if (!input.endTrial) {
        return {
          effect: created,
          cost: `${today} on the card on file.${next}`,
          refused: `The brain isn't part of the free trial. Adding it ends the trial now and charges ${today} on the card on file.${next} Only if the person agrees, call again with endTrial: true and confirm: true.`,
        };
      }
      return { effect: `Ends the free trial now, then ${created.charAt(0).toLowerCase()}${created.slice(1)}`, cost: `${today} on the card on file, before the brain is created.${next} If the card is declined, nothing is charged and the trial continues. ${tokens}` };
    },
    call: (client, input, options) => client.brain.create(input, options),
  }),
  catalogTool({
    name: "brain_command",
    surfaces: PUBLIC,
    description: "Start, stop or restart the brain.",
    input: brainCommandInput,
    permission: "manageAgents",
    readOnly: false,
    confirm: async (_client, input) => (input.action === "start" ? null : { effect: input.action === "stop" ? "Stops the brain: agents cannot search it or save to it until it is started again." : "Restarts the brain: for a minute agents cannot search it or save to it." }),
    call: (client, input, options) => client.brain.command(input, options),
  }),
  catalogTool({
    name: "brain_hard_reboot",
    surfaces: PUBLIC,
    description: "Power the brain's server off and on at the cloud provider, for a brain that does not answer.",
    input: emptyInput,
    permission: "manageAgents",
    readOnly: false,
    confirm: async () => ({ effect: "Powers the brain's server off and on. For a few minutes agents cannot search it or save to it." }),
    call: (client, _input, options) => client.brain.hardReboot(undefined, options),
  }),
  catalogTool({
    name: "brain_delete",
    surfaces: PUBLIC,
    description: "Delete the brain. A final backup is taken first unless withoutBackup is set. brainName is the brain's name, as the person would type it in the console.",
    // `brainName`, not `confirmName`: that field means "lose this disk" on the agent tools, and no tool offers it.
    input: z.object({ brainName: brainDeleteInput.shape.confirmName.describe("The brain's name, as brain_get shows it"), withoutBackup: brainDeleteInput.shape.withoutBackup }),
    permission: "manageAgents",
    readOnly: false,
    confirm: async (_client, input) => ({ effect: input.withoutBackup ? "Deletes the brain and everything the agents saved in it, with no final backup: it cannot be brought back." : "Deletes the brain. A final backup is taken first; without restoring it, what the agents saved is gone." }),
    call: (client, input, options) => client.brain.delete({ confirmName: input.brainName, withoutBackup: input.withoutBackup }, options),
  }),
  catalogTool({
    name: "brain_connect",
    surfaces: PUBLIC,
    description: 'Give an agent the brain, read and write or read only. The firewall sends the person a code: change_status with area "brain", then change_confirm.',
    input: brainConnectInput,
    permission: "manageAgents",
    readOnly: false,
    agent: { target: "agentVmId", self: "request", codeArea: "brain", what: "Use the organization's brain (read and write, or read only)", title: (i, t) => `Give ${t} the brain (${i.scope === "read" ? "read only" : "read and write"})` },
    call: (client, input, options) => client.brain.connect(input, options),
  }),
  catalogTool({
    name: "brain_disconnect",
    surfaces: PUBLIC,
    description: "Take the brain away from an agent: it can no longer search it or save to it.",
    input: brainDisconnectInput,
    permission: "manageAgents",
    readOnly: false,
    // A request like connecting: brain changes go through the firewall's code.
    agent: { target: "agentVmId", self: "request", codeArea: "brain", what: "Stop using the organization's brain", title: (_i, t) => `Take the brain away from ${t}` },
    call: (client, input, options) => client.brain.disconnect(input, options),
  }),
  catalogTool({
    name: "brain_set_capture",
    surfaces: PUBLIC,
    description:
      "Turn \"Save what it learns automatically\" on or off for an agent that uses the brain: after a conversation or a meeting, it saves a short summary of people, companies, meetings and projects (never the conversation). Acts only for Read and write agents. No code either way.",
    input: brainCaptureInput,
    permission: "manageAgents",
    readOnly: false,
    // Off only takes something away: an agent may do that to itself. On is asked for.
    agent: {
      target: "agentVmId",
      self: "direct",
      peer: "request",
      narrowing: (i) => !i.enabled,
      what: "Turn automatic saving to the organization's brain on or off",
      title: (i, t) => `${i.enabled ? "Let" : "Stop"} ${t} save${i.enabled ? "" : "ing"} what it learns to the brain automatically`,
    },
    call: (client, input, options) => client.brain.setCapture(input, options),
  }),
  catalogTool({
    name: "brain_set_model",
    surfaces: PUBLIC,
    description: "Choose the model for the brain's own work (its nightly run and the rewording of searches): gpt-5.6-luna (default, inexpensive) or gpt-5.6-terra (about ten times the cost). brain_get shows the expected cost of a night on each.",
    input: brainModelInput,
    permission: "manageAgents",
    readOnly: false,
    confirm: async (client, input, options) => {
      const view = await client.brain.get(undefined, options);
      const night = view.brain?.models.find((m) => m.id === input.model)?.nightUsd;
      return {
        effect: `The brain's nightly run and search rewording use ${BRAIN_MODEL_LABEL[input.model]}. The brain restarts once to pick it up.`,
        cost: night === undefined ? "Paid from the plan's included AI tokens." : `About $${night.toFixed(2)} a night from the plan's included AI tokens.`,
      };
    },
    call: (client, input, options) => client.brain.setModel(input, options),
  }),
  catalogTool({
    name: "brain_apps",
    surfaces: PUBLIC,
    description:
      "Outside AI apps on the brain's own MCP address (Claude, ChatGPT, Cursor, Claude Code, Codex): each app's name, who connected it, read only or read and write, its end date, its status (connected, expired, waiting for the code) and when it last used the brain; and the address apps add (mcpUrl). An app is added from the app itself: it signs in, and a person approves it in the console. Never what is in the brain.",
    input: emptyInput,
    permission: "viewAgents",
    readOnly: true,
    call: async (client, _input, options) => {
      const view = await client.brain.get(undefined, options);
      return { mcpUrl: view.brain?.mcpUrl ?? null, apps: view.brain?.clients ?? [], change: view.brain?.change?.clientId ? view.brain.change : null };
    },
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "brain_app_change",
    surfaces: PUBLIC,
    description:
      'Change an outside app\'s access to the brain: read only or read and write, and its end date (expiresAt, ISO; null for none). Read only and an earlier end date apply at once. Read and write, a later end date or none at all need the firewall\'s code: change_status with area "brain", then change_confirm.',
    input: brainClientChangeInput,
    permission: "manageAgents",
    readOnly: false,
    call: (client, input, options) => client.brain.clientChange(input, options),
  }),
  catalogTool({
    name: "brain_app_remove",
    surfaces: PUBLIC,
    description: "Take an outside app off the brain: its next call is refused. No code needed. To use the brain again the app signs in again and a person approves it.",
    input: brainClientRemoveInput,
    permission: "manageAgents",
    readOnly: false,
    confirm: async () => ({ effect: "The app can no longer search the brain or save to it." }),
    call: (client, input, options) => client.brain.clientRemove(input, options),
  }),
  catalogTool({
    name: "brain_page",
    surfaces: PUBLIC,
    description: "The brain's page in the console, where the person reads what is in it.",
    input: emptyInput,
    permission: "viewAgents",
    readOnly: true,
    call: async () => consolePage("/dashboard/brain", "The Brain page: its Overview, its pages, the agents that use it, and its settings."),
    select: (r) => r,
  }),
];
