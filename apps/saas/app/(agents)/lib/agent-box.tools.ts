import { z } from "zod";
import { PUBLIC, catalogTool, consolePage, emptyInput, project, scrubCodes } from "@/lib/tools/catalog-tool";
import { vmPowerSchema } from "@/app/(vm)/rpc/vm.schema";
import { growStorageSchema, storageVmSchema } from "./storage.schema";
import { startUpdateSchema } from "./agent-update.schema";
import { diskStatusInput } from "@/app/(vm)/lib/disk.schema";

/**
 * An agent's box (docs/plans/mcp-parity.md, PR 3): the reads the create form and the agent's page
 * use, a hard reboot, its storage, its disk's state, its update. Unlocking a disk stays in the
 * console: the passphrase is sealed in the person's browser.
 */
export const tools = [
  catalogTool({
    name: "agents_quota",
    surfaces: PUBLIC,
    description: "How many agents the plan includes, how many the organization has, and whether another can be created now.",
    input: emptyInput,
    permission: "viewAgents",
    readOnly: true,
    call: (client, _input, options) => client.agents.getAgentQuota(undefined, options),
    select: (r) => project(r, "plan planLabel used included remaining canCreate reason overridden"),
  }),
  catalogTool({
    name: "agents_placement",
    surfaces: PUBLIC,
    description: "The machine sizes and locations this organization may create agents in, with what each size costs and whether it is in stock.",
    input: emptyInput,
    permission: "viewAgents",
    readOnly: true,
    call: (client, _input, options) => client.agents.getPlacement(undefined, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "agents_live",
    surfaces: PUBLIC,
    description: "Each agent's traffic line, last action and whether the health check finds it unreachable: what the Agents list shows.",
    input: emptyInput,
    permission: "viewAgents",
    readOnly: true,
    call: (client, _input, options) => client.agents.live(undefined, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "agents_hard_reboot",
    surfaces: PUBLIC,
    description:
      "Power an agent's server off and on at the cloud provider, for a box that does not answer. What it was doing is cut off. Refused with a reason when its disk is not paired with the firewall; that is forced only on the agent's page in the console.",
    // Without `confirmUnpaired` / `confirmName`: a person confirms losing a disk in the console, never an app for them.
    input: vmPowerSchema.omit({ confirmUnpaired: true, confirmName: true }),
    permission: "manageAgents",
    readOnly: false,
    confirm: async () => ({ effect: "Powers the agent's server off and on. Whatever it was doing is cut off, and it is offline for a minute or two." }),
    agent: { target: "id", self: "request", peer: "request", what: "Hard reboot an agent's server (power off and on at the cloud provider), for a box that does not answer", title: (_i, t) => `Hard reboot ${t}` },
    call: (client, input, options) => client.vm.hardRebootVm(input, options),
  }),
  catalogTool({
    name: "agent_storage_get",
    surfaces: PUBLIC,
    description: "An agent's encrypted storage: its size, the most it can grow to, what is in use, and the sizes it can grow to now.",
    input: storageVmSchema,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.agentStorage.get(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "agent_storage_grow",
    surfaces: PUBLIC,
    description: "Make an agent's encrypted storage larger, to one of the sizes agent_storage_get offers. It never gets smaller again. The server's disk does not change, so the bill does not either.",
    input: growStorageSchema,
    permission: "manageAgents",
    readOnly: false,
    confirm: async (_client, input) => ({ effect: `Grows the agent's storage to ${input.targetGb} GB. Storage never shrinks again.` }),
    agent: { target: "vmId", self: "request", peer: "request", what: "Grow an agent's encrypted storage to a larger size in GB (it never shrinks)", title: (i, t) => `Grow the storage of ${t} to ${i.targetGb} GB` },
    call: (client, input, options) => client.agentStorage.grow(input, options),
  }),
  catalogTool({
    name: "agent_disk_status",
    surfaces: PUBLIC,
    description: "Whether an agent's encrypted disk is open, locked or still pairing with the firewall. Unlocking one is done in the console with the recovery key.",
    input: diskStatusInput,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.disk.getDiskStatus(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "agent_update_get",
    surfaces: PUBLIC,
    description: "Whether an agent has an update waiting: its version, the release's changes, and how a running update is going.",
    input: startUpdateSchema,
    // A pending change says who the code went to; owners and admins only, like update_all_plan.
    permission: "manageAgents",
    readOnly: true,
    call: (client, input, options) => client.agentUpdate.get(input, options),
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "agent_update_start",
    surfaces: PUBLIC,
    description:
      'Update an agent to the current release. Its firewall sends the person a confirmation code: poll change_status with area "agent_update", ask the person for the code, then change_confirm. The agent restarts while it updates.',
    input: startUpdateSchema,
    permission: "manageAgents",
    readOnly: false,
    agent: { target: "vmId", self: "request", peer: "request", codeArea: "agent_update", what: "Update an agent to the current release (it restarts while it updates)", title: (_i, t) => `Update ${t}` },
    call: (client, input, options) => client.agentUpdate.start(input, options),
  }),
  catalogTool({
    name: "agents_page",
    surfaces: PUBLIC,
    description: "The console page of an agent, for what needs the person's browser: its files, logs, WhatsApp sign-in, its browser, or unlocking its disk.",
    input: z.object({ vmId: z.string().min(1).max(100) }),
    permission: "viewAgents",
    readOnly: true,
    call: async (_client, input) => consolePage(`/dashboard/agents/${encodeURIComponent(input.vmId)}`, "The agent's page in the console: Files, Logs, Watch (its browser), and the disk and WhatsApp steps."),
    select: (r) => r,
  }),
];
