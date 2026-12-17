import { PUBLIC, catalogTool, emptyInput, project } from "@/lib/tools/catalog-tool";
import type { ConfirmPreview, ToolCall, ToolClient } from "@/lib/tools/types";
import {
  deleteVmSchema,
  vmIdSchema,
  vmStopSchema,
  destroyVmSchema,
  IDLE_FIREWALL_USD_PER_DAY,
} from "@/app/(vm)/rpc/vm.schema";
import { createAgentSchema } from "@/app/(agents)/lib/agents.schema";
import { startResizeSchema, type ResizeTargetView } from "@/app/(agents)/lib/resize.schema";

export const tools = [
  catalogTool({
    name: "agents_list",
    surfaces: PUBLIC,
    description: "Agents list. Returns metadata only.",
    input: emptyInput,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.vm.listVms(undefined, options),
    select: (result) =>
      project(
        result,
        "id name displayName status stopReason state vmId createdAt updatedAt model channels pendingRequests provider adopted level mode egressLine pairing agentAddr unreachable",
      ),
  }),
  catalogTool({
    name: "agents_get",
    surfaces: PUBLIC,
    description: "Agents get. Returns metadata only, and the machine: system, architecture, where it runs (Hetzner type and city, Docker server, or a machine you run) and its CPUs, memory and disk where known.",
    input: deleteVmSchema,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.vm.getVm(input, options),
    select: (result) =>
      project(
        result,
        // `machine`: where it runs and on what (app/(vm)/lib/machine-info.ts).
        "id name displayName status stopReason state vmId createdAt updatedAt size location provider adopted level mode egressLine pairing agentAddr unreachable machine os arch where cpus memoryGb diskGb limits",
      ),
  }),
  catalogTool({
    name: "agents_create",
    // Also for a connected app (owner decision, 12 October 2026): owners and admins with "Change
    // settings", capped by the plan's agent limit like the New agent button.
    surfaces: PUBLIC,
    description:
      "Create one agent, from a template (see templates_list). On a self-hosted console with servers on Private cloud, dockerHostId (docker_hosts_list) creates it in Docker there instead. The agent is billed like one made in the console: beyond the agents the plan's price includes, it adds a monthly charge. The plan's agent limit applies. Call without confirm first to read the cost, tell the person, then call with confirm: true.",
    // Without `startSkills`: that field says which skills a person was shown in the New agent
    // dialog, and creating confirms them. A caller here shows no list, so it confirms none and the
    // agent starts with none of the organization's skills.
    // Nor a machine size, a location, channels or a backup to start from: those are choices of the
    // console's dialog (docs/features/mcp.md). The agent gets the recommended size in the
    // organization's region and no channel.
    // `dockerHostId` on a self-hosted console with Docker hosts (docker_hosts_list); `dockerInside` is
    // left out: running an agent --privileged is a person's choice in the console's dialog.
    input: createAgentSchema.pick({ name: true, slug: true, template: true, note: true, timeZone: true, dockerHostId: true }),
    permission: "manageAgents",
    readOnly: false,
    confirm: (client, _input, options) => createPreview(client, 1, options),
    call: (client, input, options) => client.agents.createAgent({ ...input, channels: [] }, options),
    select: (result) => project(result, "id name displayName hostname status createdAt"),
  }),
  catalogTool({
    name: "agents_start",
    surfaces: PUBLIC,
    description:
      "Agents start. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: vmIdSchema,
    permission: "manageAgents",
    readOnly: false,
    agent: { target: "id", peer: "request", what: "Start an agent's OpenClaw", title: (_i, t) => `Start ${t}` },
    call: (client, input, options) => client.vm.startVm(input, options),
  }),
  catalogTool({
    name: "agents_stop",
    surfaces: PUBLIC,
    description:
      "Agents stop: stops the agent's OpenClaw. `note` (optional) is shown on the agent's card with who stopped it. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: vmStopSchema,
    permission: "manageAgents",
    readOnly: false,
    agent: { target: "id", self: "direct", peer: "request", what: "Stop an agent's OpenClaw (its server keeps running; a person starts it again from the console)", title: (_i, t) => `Stop ${t}` },
    call: (client, input, options) => client.vm.stopVm(input, options),
  }),
  catalogTool({
    name: "agents_restart",
    surfaces: PUBLIC,
    description:
      "Agents restart. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: vmIdSchema,
    permission: "manageAgents",
    readOnly: false,
    agent: { target: "id", self: "direct", peer: "request", what: "Restart an agent's OpenClaw", title: (_i, t) => `Restart ${t}` },
    call: (client, input, options) => client.vm.restartVm(input, options),
  }),
  catalogTool({
    name: "agents_openclaw_doctor",
    surfaces: PUBLIC,
    description:
      "Run OpenClaw doctor on an agent: stops its OpenClaw, runs `openclaw doctor --fix --non-interactive` (OpenClaw's safe migrations and repairs, up to 15 minutes) and starts it again. For an agent that stopped answering or broke after an update. Answers at once; read the result with agents_openclaw_doctor_status. Refused while the agent's server is off, while OpenClaw was stopped on purpose, and on an agent whose software is too old.",
    input: vmIdSchema,
    permission: "manageAgents",
    readOnly: false,
    agent: { target: "id", self: "direct", peer: "request", what: "Run OpenClaw doctor on an agent (its OpenClaw stops for a few minutes while it runs)", title: (_i, t) => `Run OpenClaw doctor on ${t}` },
    call: (client, input, options) => client.vm.openclawDoctor(input, options),
  }),
  catalogTool({
    name: "agents_openclaw_doctor_status",
    surfaces: PUBLIC,
    description:
      "The last OpenClaw doctor run on an agent: phase (running, done, failed), whether OpenClaw started again, and the end of its output (the agent's secrets masked). `available` says whether it can be run now, and `unavailable` why not.",
    input: vmIdSchema,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.vm.openclawDoctorStatus(input, options),
  }),
  catalogTool({
    name: "agents_pause",
    surfaces: PUBLIC,
    description:
      "Agents pause: powers the agent's server off. `note` (optional) is shown on the agent's card with who stopped it. Refused with reason disk_unpaired while the agent's disk is not paired with the firewall, and with reason disk_unrecoverable while nothing could open the disk afterwards, when it would lose everything on the agent; either can be forced only on the agent's page in the console, so tell the human what the refusal says. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: vmStopSchema,
    permission: "manageAgents",
    readOnly: false,
    agent: { target: "id", self: "direct", peer: "request", what: "Pause an agent: its server is powered off until a person resumes it from the console", title: (_i, t) => `Pause ${t}` },
    call: (client, input, options) => client.vm.pauseVm(input, options),
  }),
  catalogTool({
    name: "agents_resume",
    surfaces: PUBLIC,
    description:
      "Agents resume. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: vmIdSchema,
    permission: "manageAgents",
    readOnly: false,
    agent: { target: "id", peer: "request", what: "Resume a paused agent", title: (_i, t) => `Resume ${t}` },
    call: (client, input, options) => client.vm.resumeVm(input, options),
  }),
  catalogTool({
    name: "agents_resize",
    surfaces: PUBLIC,
    description:
      "Agents resize: restarts the agent's server at its new size. Refused with reason disk_unpaired while the agent's disk is not paired with the firewall, and with reason disk_unrecoverable while nothing could open the disk afterwards, when it would lose everything on the agent; either can be forced only on the agent's page in the console, so tell the human what the refusal says. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    // Without `confirmUnpaired`: a person confirms that in the console, never a connected app for them.
    input: startResizeSchema.omit({ confirmUnpaired: true, confirmName: true }),
    permission: "manageAgents",
    readOnly: false,
    agent: { target: "vmId", self: "request", peer: "request", what: "Resize an agent's server (it restarts at the new size, and the bill can change)", title: (i, t) => `Resize ${t} to ${i.size}` },
    confirm: async (client, input, options) => {
      const options_ = await client.agentResize.getResize({ id: input.vmId }, options);
      const target = options_.targets.find((t) => t.size === input.size);
      if (!target) return { effect: `The agent cannot be resized to ${input.size}.`, refused: "That size is not offered for this agent." };
      return {
        effect: `Restarts the agent's server at the ${target.label} size (from ${options_.currentSizeLabel}). The agent is offline for a few minutes while it moves.`,
        cost: resizeCostLine(target),
        refused: options_.busy ?? (target.current ? "The agent already has this size." : target.blocked ? (target.note ?? "That size cannot be used for this agent now.") : null),
      };
    },
    call: (client, input, options) => client.agentResize.resizeAgent(input, options),
  }),
  catalogTool({
    name: "agents_delete",
    surfaces: PUBLIC,
    description:
      "Delete an agent and its server. Everything on the agent is lost, except what an encrypted backup holds. With keepFirewall false, deleting the organization's last agent also removes its firewall. Call without confirm first, tell the person what is lost, then call with confirm: true. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: destroyVmSchema,
    permission: "manageAgents",
    readOnly: false,
    confirm: async (client, input, options) => {
      const p = await client.vm.deletePreview(input, options);
      const firewall = p.firewallGoes
        ? " It is the organization's last agent, so its firewall server is deleted too, with the channel tokens, website logins and keys it holds. Pass keepFirewall: true to keep it."
        : p.firewallStays === "kept"
          ? ` The firewall is kept, idle, for about $${IDLE_FIREWALL_USD_PER_DAY} a day until someone tears it down on the Firewall page.`
          : p.firewallStays === "agentmail" || p.firewallStays === "phone"
            ? ` The firewall is kept, idle, for about $${IDLE_FIREWALL_USD_PER_DAY} a day: it holds the organization's ${p.firewallStays === "agentmail" ? "AgentMail key" : "Twilio account"}.`
            : "";
      return {
        effect: `Deletes the agent ${p.name} and its server. Its files, memory, chats and settings on the box are gone for good; only an encrypted backup, if there is one, can bring them back.${firewall}`,
        cost: "The agent no longer counts toward the plan. The bill goes down only for an agent beyond the ones the plan's price includes.",
      };
    },
    call: (client, input, options) => client.vm.deleteVm(input, options),
  }),

];

/** What `agents_create` and `agents_create_several` say before they act. */
export async function createPreview(client: ToolClient, adds: number, options: ToolCall): Promise<ConfirmPreview> {
  const cost = await client.agents.createCost({ adds }, options);
  return {
    effect: adds === 1 ? "Creates one agent with its own server." : `Creates ${adds} agents, each with its own server, one after the other.`,
    cost: cost.canCreate ? cost.line : null,
    refused: cost.canCreate ? null : cost.line,
  };
}

function resizeCostLine(target: ResizeTargetView): string {
  if (target.monthlyDeltaUsd > 0) return `About $${target.monthlyDeltaUsd} more a month (${target.priceLabel}).`;
  if (target.monthlyDeltaUsd < 0) return `About $${-target.monthlyDeltaUsd} less a month (${target.priceLabel}).`;
  return `No change to the bill (${target.priceLabel}).`;
}
