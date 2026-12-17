import { PUBLIC, catalogTool, emptyInput, scrubCodes } from "@/lib/tools/catalog-tool";
import { startUpdateAllSchema } from "./update-all.schema";
import { updateWindowSchema } from "./auto-update.schema";

/**
 * Updating the whole organization, and automatic updates (docs/features/agent-updates.md,
 * docs/features/auto-updates.md). Both start with the firewall's code: change_confirm with area
 * "update_all" or "auto_update".
 */
export const tools = [
  catalogTool({
    name: "update_all_plan",
    surfaces: PUBLIC,
    description: "What updating every box would do: each agent, the firewall and the brain, its version, and whether it would be updated, skipped (and why) or is current; plus a batch already running.",
    input: emptyInput,
    permission: "manageAgents",
    readOnly: true,
    call: (client, _input, options) => client.updateAll.plan(undefined, options),
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "update_all_start",
    surfaces: PUBLIC,
    description:
      'Update every box that has something to install, one after the other (or only the vmIds given). The firewall sends the person one code for the batch: poll change_status with area "update_all" and the batchId as changeId, then change_confirm (or, when the organization takes codes in the console only, the person types it there). While nobody gets confirmation codes, the batch starts at once with no code (tofu true). Each box restarts while it updates.',
    input: startUpdateAllSchema,
    permission: "manageAgents",
    readOnly: false,
    confirm: async () => ({ effect: "Updates the boxes one after the other. Each restarts while it updates, so each agent is offline for a few minutes." }),
    call: (client, input, options) => client.updateAll.start(input, options),
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "auto_update_get",
    surfaces: PUBLIC,
    description:
      "Whether automatic updates are on, and the nightly window they run in. firewallConfirmedAt null while autoUpdate is true means the firewall holds no permission (a new firewall) and nightly runs are refused: auto_update_enable asks it again. lastRun is the last nightly run, with the reason when it failed.",
    input: emptyInput,
    permission: "manageAgents",
    readOnly: true,
    call: (client, _input, options) => client.autoUpdate.get(undefined, options),
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "auto_update_set_window",
    surfaces: PUBLIC,
    description: "Set the window automatic updates run in: its first hour (0 to 23), how many hours (1 to 12), and the time zone.",
    input: updateWindowSchema,
    permission: "manageAgents",
    readOnly: false,
    call: (client, input, options) => client.autoUpdate.setWindow(input, options),
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "auto_update_enable",
    surfaces: PUBLIC,
    description: 'Turn automatic updates on: boxes update themselves in the window. The firewall sends the person a code: change_status with area "auto_update", then change_confirm. While nobody gets confirmation codes, they turn on at once with no code. Also confirms them again on a firewall that holds no permission while they are on.',
    input: emptyInput,
    permission: "manageAgents",
    readOnly: false,
    call: (client, _input, options) => client.autoUpdate.enable(undefined, options),
  }),
  catalogTool({
    name: "auto_update_disable",
    surfaces: PUBLIC,
    description: "Turn automatic updates off. Boxes then only update when someone presses Update.",
    input: emptyInput,
    permission: "manageAgents",
    readOnly: false,
    confirm: async () => ({ effect: "Turns automatic updates off. Fixes, security ones included, reach a box only when someone presses Update." }),
    call: (client, _input, options) => client.autoUpdate.disable(undefined, options),
  }),
];
