import { CONSOLE, PUBLIC, catalogTool, emptyInput, project } from "@/lib/tools/catalog-tool";
import { agentmailConsoleInput, agentmailToolInput } from "@/app/(agentmail)/lib/agentmail.schema";

export const tools = [
  catalogTool({
    name: "agentmail_status",
    surfaces: PUBLIC,
    description: "Agentmail status. Returns metadata only.",
    input: emptyInput,
    permission: "manageIntegrations",
    readOnly: true,
    call: (client, input, options) => client.agentmail.get(undefined, options),
    select: (result) =>
      project(
        result,
        "id name displayName status state vmId createdAt updatedAt account change agents summary orgId humanEmail authType inboxes inboxId address allowedSenders firewallReady supported pending recent openChange changeId kind attemptsLeft expiresAt tofu stuck",
      ),
  }),
  catalogTool({
    name: "agentmail_change",
    surfaces: PUBLIC,
    description:
      "Change AgentMail using its action-specific flow. Poll agentmail_status for change state. Verifying the person's email with the code AgentMail sends them, and importing an existing AgentMail account by its API key, are done in the console (agentmail_verify there, or the AgentMail page).",
    input: agentmailToolInput,
    permission: "manageIntegrations",
    readOnly: false,
    confirm: async (_client, input) =>
      input.action === "delete"
        ? { effect: `Deletes the inbox ${input.inboxId} at AgentMail, with every message in it. It cannot be brought back.` }
        : input.action === "forget"
          ? { effect: "Takes the inbox away from this agent. It stops receiving and sending email there." }
          : null,
    call: (client, input, options) => client.agentmail.change(input, options),
  }),
  catalogTool({
    name: "agentmail_verify",
    surfaces: CONSOLE,
    description: "Claim the AgentMail account with the code AgentMail emailed the person (claim), or import an existing account by its API key (import).",
    input: agentmailConsoleInput,
    permission: "manageIntegrations",
    readOnly: false,
    call: (client, input, options) => client.agentmail.change(input, options),
  }),

];
