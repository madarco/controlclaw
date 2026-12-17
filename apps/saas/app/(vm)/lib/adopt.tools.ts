import { PUBLIC, catalogTool, emptyInput } from "@/lib/tools/catalog-tool";
import { adoptAgentSchema, agentIdSchema, approvePairedSchema, pagesAddressSchema, removeFirewallSchema } from "./adopt.schema";

/**
 * Adopting a firewall and agents the console did not create (docs/plans/byoc.md §13), on WebMCP and
 * the public MCP. On the agents' MCP: adding an agent you run and changing the pages address are
 * requests a person approves; confirming a firewall (This is my machine) is a person's alone.
 */
export const tools = [
  catalogTool({
    name: "adoption_state",
    surfaces: PUBLIC,
    description:
      "Whether the organization's firewall is one ControlClaw created or one it runs, whether that one was confirmed, and where `controlclaw connect` reaches it. Read before offering to add a firewall or an agent you run.",
    input: emptyInput,
    permission: "viewAgents",
    readOnly: true,
    call: (client, _input, options) => client.adopt.state(undefined, options),
  }),
  catalogTool({
    name: "firewall_adopt_code",
    surfaces: PUBLIC,
    description:
      "Make a one-time code to add a firewall the organization runs on its own machine (10 minutes, one use), with the command to run there: `controlclaw install --console <url> --code -`, the code typed when it asks. Only for an organization with no firewall and no agents ControlClaw created. Give the code to the person only.",
    input: emptyInput,
    permission: "manageFirewall",
    readOnly: false,
    call: (client, _input, options) => client.adopt.firewallCode(undefined, options),
  }),
  catalogTool({
    name: "firewall_adopt_confirm",
    surfaces: PUBLIC,
    description:
      "Say that the firewall that used the adoption code is the organization's own machine (This is my machine). Until then it gets no rules, settings or commands. Compare the key fingerprint the person saw on the machine with firewall_status first.",
    input: emptyInput,
    permission: "manageFirewall",
    readOnly: false,
    consequential: true,
    call: (client, _input, options) => client.adopt.confirmFirewall(undefined, options),
  }),
  catalogTool({
    name: "firewall_adopt_reject",
    surfaces: PUBLIC,
    description:
      "Say that the firewall that used the adoption code is NOT the organization's machine (Not mine, remove it): it is removed and gets nothing from ControlClaw. Only before it was confirmed. Ask the person first.",
    input: emptyInput,
    permission: "manageFirewall",
    readOnly: false,
    consequential: true,
    call: (client, _input, options) => client.adopt.rejectFirewall(undefined, options),
  }),
  catalogTool({
    name: "firewall_adopt_remove",
    surfaces: PUBLIC,
    description:
      "Stop using the firewall the organization runs on its own machine. The machine itself is left as it is. Refused while agents you run are behind it, unless withAgents: true removes them with it. Afterwards a new firewall can be added, or agents ControlClaw creates. Ask the person first.",
    input: removeFirewallSchema,
    permission: "manageFirewall",
    readOnly: false,
    consequential: true,
    call: (client, input, options) => client.adopt.removeFirewall(input, options),
  }),
  catalogTool({
    name: "agents_adopt_paired_add",
    surfaces: PUBLIC,
    description:
      "Add the agents the firewall paired itself beyond the plan's included ones, which wait for a person: each is a line of its own on the bill (adoption_state gives how many and the price). Ask the person first.",
    input: approvePairedSchema,
    permission: "manageAgents",
    readOnly: false,
    consequential: true,
    agent: {
      target: "requestedBy",
      self: "request",
      what: "Add the agents paired on your organization's firewall that wait for a person (each is billed)",
      title: () => "Add the agents waiting on your firewall",
    },
    call: (client, _input, options) => client.adopt.approvePaired({}, options),
  }),
  catalogTool({
    name: "firewall_pages_address",
    surfaces: PUBLIC,
    description:
      "Set where browsers reach the pages of a firewall the organization runs (Website logins, Logs, content rules, Team chat): a hostname or IPv4 address, no port, with HTTPS in front of it.",
    input: pagesAddressSchema,
    permission: "manageFirewall",
    readOnly: false,
    call: (client, input, options) => client.adopt.pagesAddress(input, options),
  }),
  catalogTool({
    name: "agents_adopt_code",
    surfaces: PUBLIC,
    description:
      "Add an agent the organization runs on its own machine, behind its firewall: makes the agent and asks the firewall for a pairing code. Then read the code once with agents_adopt_pair_code and give it to the person only, with `command`, for an agent on another machine (`--mode remote`, over WireGuard). An OpenClaw on the firewall's own machine gets no code: `here` says what to run there instead, or that it is not supported (a firewall installed with install.sh).",
    input: adoptAgentSchema,
    permission: "manageAgents",
    readOnly: false,
    consequential: true,
    agent: {
      target: "requestedBy",
      self: "request",
      what: "Add an agent your organization runs on its own machine, behind its firewall",
      title: (input) => `Add an agent you run: ${input.name}`,
    },
    call: (client, input, options) => client.adopt.addAgent({ name: input.name, slug: input.slug }, options),
    select: (r) => ({ vmId: r.vmId, name: r.name, commandId: r.commandId, command: r.command, here: r.here }),
  }),
  catalogTool({
    name: "agents_adopt_pair_code",
    surfaces: PUBLIC,
    description:
      "The pairing code for an agent you run that waits to be paired: a new code from the firewall, shown once. Give it to the person only. Call again after a few seconds while it says waiting.",
    input: agentIdSchema,
    permission: "manageAgents",
    readOnly: false,
    call: async (client, input, options) => {
      const fresh = await client.adopt.renewPairCode(input, options);
      for (let i = 0; i < 15; i++) {
        const state = await client.adopt.pairCode({ vmId: fresh.vmId, commandId: fresh.commandId }, options);
        if (state.state !== "waiting") return { ...state, command: fresh.command, here: fresh.here };
        await new Promise((r) => setTimeout(r, 1000));
      }
      return { state: "waiting" as const, command: fresh.command, here: fresh.here };
    },
  }),
];
