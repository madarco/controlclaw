import { PUBLIC, catalogTool, scrubCodes } from "@/lib/tools/catalog-tool";
import { vmIdSchema } from "./tailscale.schema";

/**
 * Tailscale on an agent (docs/features/tailscale.md). Joining takes the person's Tailscale auth key,
 * so it is done in the console; reading and leaving are here.
 */
export const tools = [
  catalogTool({
    name: "tailscale_get",
    surfaces: PUBLIC,
    description: "Whether an agent is on the organization's tailnet: its node name and address, and the ssh line to reach it. Joining is done in the console (it takes a Tailscale auth key).",
    input: vmIdSchema,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.tailscale.get(input, options),
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "tailscale_leave",
    surfaces: PUBLIC,
    description: 'Take an agent off the tailnet: nobody can ssh to it that way any more. Poll change_status with area "tailscale".',
    input: vmIdSchema,
    permission: "manageTailscale",
    readOnly: false,
    // A request, not a direct change: the firewall asks for a code even to leave.
    agent: { target: "vmId", self: "request", codeArea: "tailscale", what: "Take yourself off the organization's tailnet, so nobody can ssh to you that way", title: (_i, t) => `Take ${t} off the tailnet` },
    call: (client, input, options) => client.tailscale.leave(input, options),
  }),
];
