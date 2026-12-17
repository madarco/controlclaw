import { PUBLIC, catalogTool, emptyInput, project } from "@/lib/tools/catalog-tool";
import {
  engageKillSchema,
  releaseKillSchema,
} from "@/app/(kill)/lib/kill-switch.schema";

export const tools = [
  catalogTool({
    name: "kill_switch_status",
    surfaces: PUBLIC,
    description: "Kill switch status. Returns metadata only.",
    input: emptyInput,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.killSwitch.get(undefined, options),
    select: (result) =>
      project(
        result,
        "id name displayName status state vmId createdAt updatedAt engaged agents agentName source enforcement openclawStopped at stoppedCount failedCount firewallReachable needsCode pending recent openChange changeId kind attemptsLeft expiresAt tofu stuck",
      ),
  }),
  catalogTool({
    name: "kill_switch_engage",
    surfaces: PUBLIC,
    description:
      "Kill switch engage. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: engageKillSchema,
    permission: "manageKillSwitch",
    readOnly: false,
    agent: { target: "vmId", self: "direct", peer: "request", fixed: { confirm: "STOP" }, what: "Engage the emergency stop for an agent: it is cut off from the internet and its channels until a person releases it with a confirmation code", title: (_i, t) => `Emergency stop for ${t}` },
    call: (client, input, options) => client.killSwitch.engage(input, options),
  }),
  catalogTool({
    name: "kill_switch_release",
    surfaces: PUBLIC,
    description:
      "Kill switch release. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: releaseKillSchema,
    permission: "manageKillSwitch",
    readOnly: false,
    call: (client, input, options) => client.killSwitch.release(input, options),
  }),

];
