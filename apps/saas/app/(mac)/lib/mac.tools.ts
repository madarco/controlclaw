import { PUBLIC, catalogTool, scrubCodes } from "@/lib/tools/catalog-tool";
import { deviceRemoveSchema, deviceRequestSchema, vmIdSchema } from "./mac.schema";

/**
 * The Mac app's devices on an agent (docs/features/mac-app.md): the computers that may drive it.
 * Approving one lets it in, so it needs the firewall's code (change_confirm, area "mac").
 */
export const tools = [
  catalogTool({
    name: "mac_devices_get",
    surfaces: PUBLIC,
    description: "The Mac app devices of an agent: those waiting to be approved and those paired, with their names and kinds.",
    input: vmIdSchema,
    permission: "viewAgentDevices",
    readOnly: true,
    call: (client, input, options) => client.mac.get(input, options),
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "mac_device_approve",
    surfaces: PUBLIC,
    description: 'Approve a device waiting to pair with an agent: it can then drive the agent. The firewall sends the person a code: change_status with area "mac", then change_confirm.',
    input: deviceRequestSchema,
    permission: "manageAgentDevices",
    readOnly: false,
    agent: { target: "vmId", self: "request", codeArea: "mac", what: "Approve a Mac app device waiting to pair with you, by its request id", title: (i, t) => `Approve the device ${i.requestId} on ${t}` },
    call: (client, input, options) => client.mac.approve(input, options),
  }),
  catalogTool({
    name: "mac_device_reject",
    surfaces: PUBLIC,
    description: "Turn away a device waiting to pair with an agent.",
    input: deviceRequestSchema,
    permission: "manageAgentDevices",
    readOnly: false,
    // A request: the firewall asks for a code for every device change.
    agent: { target: "vmId", self: "request", codeArea: "mac", what: "Turn away a Mac app device waiting to pair with you", title: (i, t) => `Turn away the device ${i.requestId} on ${t}` },
    call: (client, input, options) => client.mac.reject(input, options),
  }),
  catalogTool({
    name: "mac_device_remove",
    surfaces: PUBLIC,
    description: "Remove a paired device from an agent: it can no longer drive it.",
    input: deviceRemoveSchema,
    permission: "manageAgentDevices",
    readOnly: false,
    agent: { target: "vmId", self: "request", codeArea: "mac", what: "Remove a paired Mac app device from yourself, so it can no longer drive you", title: (i, t) => `Remove the device ${i.deviceId} from ${t}` },
    call: (client, input, options) => client.mac.remove(input, options),
  }),
];
