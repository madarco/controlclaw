import { PUBLIC, catalogTool, consolePage, emptyInput, scrubCodes } from "@/lib/tools/catalog-tool";
import { doctorSessionSchema, doctorStartSchema, doctorVmSchema } from "./doctor.schema";

/**
 * Doctor: a coding agent on the firewall that repairs an agent (docs/features/agent-doctor.md).
 * Starting one needs the firewall's code (change_confirm, area "doctor", the session id as the
 * changeId). What the coding agent and the person say to each other is on the agent's page, not here.
 */
export const tools = [
  catalogTool({
    name: "doctor_get",
    surfaces: PUBLIC,
    description: "Doctor for an agent: whether it can run, the coding agents and keys it can use, and its sessions with their state and cost. Never a transcript.",
    input: doctorVmSchema,
    permission: "manageAgents",
    readOnly: true,
    call: (client, input, options) => client.doctor.get(input, options),
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "doctor_models",
    surfaces: PUBLIC,
    description: "The models each coding agent can use for Doctor on this agent.",
    input: doctorVmSchema,
    permission: "manageAgents",
    readOnly: true,
    call: (client, input, options) => client.doctor.models(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "doctor_start",
    surfaces: PUBLIC,
    description:
      'Start a Doctor session on an agent: a coding agent (claude, codex or pi) on the firewall, with one of the organization\'s keys and a model (doctor_get, doctor_models). Any of cli, credentialId and model left out is picked as Doctor\'s forms pick it: a ChatGPT subscription, then an API key, then the AI Gateway, then the included tokens, with the coding agent made for it and its first model. It spends that key\'s tokens: there is no ceiling a session, but a session ends after two hours at most, or sooner when idle, and included AI tokens count against the plan\'s monthly allowance (doctor_get says which key is which). The firewall sends the person a code: poll change_status with area "doctor" and the sessionId as changeId, then change_confirm (or, when the organization takes codes in the console only, the person types it there). The person talks to it on the agent\'s Doctor tab.',
    input: doctorStartSchema,
    permission: "manageAgents",
    readOnly: false,
    confirm: async (_client, input) => ({ effect: `Starts a ${input.cli ?? "Doctor"} session on the firewall with access to the agent's box, to repair it.`, cost: `It spends the tokens of the key it uses${input.model ? `, with ${input.model}` : " (picked as Doctor's forms pick it)"}: no ceiling a session, but it ends after two hours at most, and included AI tokens count against the plan's monthly allowance.` }),
    call: (client, input, options) => client.doctor.start(input, options),
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "doctor_status",
    surfaces: PUBLIC,
    description: "A Doctor session's state: waiting for the code, running, ended or failed, and why it ended.",
    input: doctorSessionSchema,
    permission: "manageAgents",
    readOnly: true,
    call: (client, input, options) => client.doctor.status(input, options),
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "doctor_stop",
    surfaces: PUBLIC,
    description: "Stop a Doctor session.",
    input: doctorSessionSchema,
    permission: "manageAgents",
    readOnly: false,
    call: (client, input, options) => client.doctor.stop(input, options),
  }),
  catalogTool({
    name: "doctor_page",
    surfaces: PUBLIC,
    description: "Where the person talks to a Doctor session, or starts the firewall's own Doctor when the console cannot reach the agent.",
    input: emptyInput,
    permission: "manageAgents",
    readOnly: true,
    call: async () => consolePage("/dashboard/firewall", "The Firewall page: Doctor for the firewall, and links to each agent's Doctor tab."),
    select: (r) => r,
  }),
];
