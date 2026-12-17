import { z } from "zod";
import { catalogTool, emptyInput, PUBLIC } from "@/lib/tools/catalog-tool";
import type { ToolCall, ToolClient } from "@/lib/tools/types";
import { LIMITS, ruleEntry, setAgentOutboundInput, type EmailChange } from "./email-rules.schema";

const WIDENS =
  'Returns changeId. This widens the email rules, so the firewall sends the human a six-digit code: poll change_status with area "email", ask the human for the code, then change_confirm. Never guess the code.';
const NARROWS =
  'Applies at once on the firewall; no code. Poll change_status with area "email" for the result.';
const entry = ruleEntry.describe(
  'value: an address (bob@example.com) or a whole domain (@example.com); mailbox: null for every mailbox, or "agentmail:<inbox>" / "gmail:<address>"',
);

const change = (client: ToolClient, c: EmailChange, options: ToolCall) =>
  client.emailRules.change({ change: c }, options);

/** Email rules (docs/plans/email-rules.md). Widening changes return a changeId and need the human's code. */
export const tools = [
  catalogTool({
    name: "email_get_rules",
    surfaces: PUBLIC,
    description:
      "Read the organization's email rules from the firewall: who may email the agents, whom they may email, limits, and how many messages were held back this week (sender domain and reason only, never content).",
    input: emptyInput,
    permission: "manageSecurityRules",
    readOnly: true,
    call: async (client, _, options) => ({
      ...(await client.emailRules.get(undefined, options)),
      mailboxes: await client.emailRules.mailboxes(undefined, options),
    }),
    select: (r) => r,
  }),
  catalogTool({
    name: "email_add_sender",
    surfaces: PUBLIC,
    description: `Allow an address or domain to email the agents. Mail must still pass DKIM/DMARC. ${WIDENS}`,
    input: z.object({ entry }),
    permission: "manageSecurityRules",
    agent: { target: "entry", mailbox: true, self: "request", codeArea: "email", what: "Let an address or domain email one of your own mailboxes", title: (i, t) => `Let ${i.entry.value} email ${t}` },
    call: (client, input, options) =>
      change(client, { action: "add_sender", entry: input.entry }, options),
  }),
  catalogTool({
    name: "email_remove_sender",
    surfaces: PUBLIC,
    description: `Stop an address or domain from emailing the agents. ${NARROWS}`,
    input: z.object({ entry }),
    permission: "manageSecurityRules",
    agent: { target: "entry", mailbox: true, self: "direct", what: "Stop an address or domain from emailing one of your own mailboxes (only an entry for that mailbox, never one for every mailbox)", title: (i, t) => `Stop ${i.entry.value} emailing ${t}` },
    call: (client, input, options) =>
      change(client, { action: "remove_sender", entry: input.entry }, options),
  }),
  catalogTool({
    name: "email_set_inbound_auth",
    surfaces: PUBLIC,
    description: `"dmarc": accept only mail that passes DMARC. "aligned": also accept a DKIM signature from the sender's own domain (domains without DMARC). Moving to "aligned" widens: ${WIDENS}`,
    input: z.object({ requireAuth: z.enum(["aligned", "dmarc"]) }),
    permission: "manageSecurityRules",
    call: (client, input, options) =>
      change(
        client,
        { action: "set_inbound_auth", requireAuth: input.requireAuth },
        options,
      ),
  }),
  catalogTool({
    name: "email_add_recipient",
    surfaces: PUBLIC,
    description: `Let the agents send email to an address or domain without asking. ${WIDENS}`,
    input: z.object({ entry }),
    permission: "manageSecurityRules",
    agent: { target: "entry", mailbox: true, self: "request", codeArea: "email", what: "Email an address or domain from one of your own mailboxes without asking each time", title: (i, t) => `Let ${t} email ${i.entry.value} without asking` },
    call: (client, input, options) =>
      change(client, { action: "add_recipient", entry: input.entry }, options),
  }),
  catalogTool({
    name: "email_remove_recipient",
    surfaces: PUBLIC,
    description: `Remove an allowed recipient. ${NARROWS}`,
    input: z.object({ entry }),
    permission: "manageSecurityRules",
    agent: { target: "entry", mailbox: true, self: "direct", what: "Ask before emailing an address or domain again from one of your own mailboxes (only an entry for that mailbox)", title: (i, t) => `${t} asks before emailing ${i.entry.value}` },
    call: (client, input, options) =>
      change(
        client,
        { action: "remove_recipient", entry: input.entry },
        options,
      ),
  }),
  catalogTool({
    name: "email_set_outbound",
    surfaces: PUBLIC,
    description: `Outgoing email: mode "listed" (only listed recipients), "ask" (ask the owner for anyone new), "anyone" (any address, with no list check and no request; the limits still apply) or "block"; whether people allowed to email an agent may get replies; limits per mailbox per hour (${LIMITS.perHour.min}-${LIMITS.perHour.max}) and per day (${LIMITS.perDay.min}-${LIMITS.perDay.max}). With mailbox set, sets that mailbox's mode (it can only be stricter than the organization's; null mode follows the organization). Loosening a mode or turning replies back on widens (${WIDENS}); limits and stricter settings apply at once.`,
    input: z.object({
      mailbox: z.string().optional(),
      mode: z.enum(["listed", "ask", "block", "anyone"]).nullable().optional(),
      repliesToSenders: z.boolean().optional(),
      perHour: z
        .number()
        .int()
        .min(LIMITS.perHour.min)
        .max(LIMITS.perHour.max)
        .optional(),
      perDay: z
        .number()
        .int()
        .min(LIMITS.perDay.min)
        .max(LIMITS.perDay.max)
        .optional(),
    }),
    permission: "manageSecurityRules",
    call: (client, input, options) =>
      input.mailbox
        ? change(
            client,
            {
              action: "set_mailbox_mode",
              mailbox: input.mailbox,
              mode: input.mode ?? null,
            },
            options,
          )
        : change(
            client,
            {
              action: "set_outbound",
              mode: input.mode ?? undefined,
              repliesToSenders: input.repliesToSenders,
              perHour: input.perHour,
              perDay: input.perDay,
            },
            options,
          ),
  }),
  catalogTool({
    name: "email_set_agent_outbound",
    surfaces: PUBLIC,
    description:
      'Make one agent\'s own mailbox send at most as freely as "listed" (only listed recipients), "ask" (ask the owner for anyone new) or "block". Narrowing only: a mailbox that is already as strict or stricter is left as it is, and it never loosens anything (use email_set_outbound for that, which needs the human\'s code). Does nothing for an agent with no mailbox.',
    input: setAgentOutboundInput,
    permission: "manageSecurityRules",
    call: (client, input, options) => client.emailRules.setAgentOutbound(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "email_mailboxes",
    surfaces: PUBLIC,
    description: "The mailboxes the email rules apply to: each agent's AgentMail inbox and the Google account's Gmail, with the agent each belongs to.",
    input: emptyInput,
    permission: "manageSecurityRules",
    readOnly: true,
    call: (client, _input, options) => client.emailRules.mailboxes(undefined, options),
    select: (r) => r,
  }),
];
