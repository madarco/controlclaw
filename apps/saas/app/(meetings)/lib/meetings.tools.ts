import { PUBLIC, catalogTool, consolePage, scrubCodes } from "@/lib/tools/catalog-tool";
import { meetingsInstructionsInput, meetingsPolicyInput, meetingsVmInput } from "./meetings.schema";

/**
 * An agent's meetings (docs/features/meetings.md): whether it joins Google Meet, how, and the
 * meeting instructions it follows there. Turning meetings on, or new instructions, need the
 * firewall's code (change_confirm, area "meetings", with the agent's id as the changeId):
 * instructions are words the agent acts on, so they are confirmed like any change that could be
 * used against it.
 */
const vmInput = meetingsVmInput;

export const tools = [
  catalogTool({
    name: "meetings_get",
    surfaces: PUBLIC,
    description: "An agent's meetings settings: on or off, transcript or realtime, its voice and wake words, auto-join, follow-up, the meeting instructions, and a change waiting for its code. `vm.meetingsOff` true: the agent's OpenClaw has no meetings yet, so it joins nothing whatever the settings say.",
    input: vmInput,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.meetings.get(input, options),
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "meetings_save",
    surfaces: PUBLIC,
    description:
      'Save an agent\'s meetings settings (policy, as meetings_get\'s `desired`) and, optionally, new meeting instructions (text, and the version meetings_get returned). Turning meetings on, more access, or new instructions need the firewall\'s code: change_status with area "meetings" and the agent\'s id as changeId, then change_confirm.',
    input: vmInput.extend({
      policy: meetingsPolicyInput.optional().describe("The whole meetings policy, as meetings_get's `desired` with your changes; left out, the current one is kept"),
      instructions: meetingsInstructionsInput.optional(),
    }),
    permission: "manageAgents",
    readOnly: false,
    agent: { target: "vmId", self: "request", codeArea: "meetings", what: "Change your meetings settings or your meeting instructions (your owner confirms them with a code)", title: (i, t) => (i.instructions ? `New meeting instructions for ${t}` : `Meetings settings for ${t}`) },
    // A save always carries a policy: with only instructions, the one that stands now is sent again.
    call: async (client, input, options) => {
      const policy = input.policy ?? ((await client.meetings.get({ vmId: input.vmId }, options)).desired as unknown as NonNullable<typeof input.policy>);
      return client.meetings.change({ vmId: input.vmId, action: "save", policy, ...(input.instructions ? { instructions: input.instructions } : {}) }, options);
    },
    // Said as a change, as change_status says it: the agent's id is the changeId, and an approved
    // agent request knows a code may be waiting.
    select: (r, input) => ({ changeId: input.vmId, vmId: input.vmId, status: (r as { state?: string }).state ?? null }),
  }),
  catalogTool({
    name: "meetings_page",
    surfaces: PUBLIC,
    description: "The agent's Meetings tab in the console, and the agent's own Meetings page with the notes and transcripts.",
    input: vmInput,
    permission: "viewAgents",
    readOnly: true,
    call: async (_client, input) => consolePage(`/dashboard/agents/${encodeURIComponent(input.vmId)}#meetings`, "The agent's Meetings tab: its settings and instructions; the notes are on the agent's own Meetings page, opened from there."),
    select: (r) => r,
  }),
];
