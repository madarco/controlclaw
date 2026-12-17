import { z } from "zod";
import { hasPermission, type Permission } from "@/lib/permissions";
import { containerCode } from "@controlclaw/console-ui/lib/container-code";
import { PUBLIC, catalogTool, changeResult, forbidden, safeSentVia } from "./catalog-tool";
import type { ToolCall, ToolClient } from "./types";
import {
  confirmLlmChangeSchema as modelsConfirm,
  changeIdSchema as modelsId,
} from "@/app/(llm)/lib/llm.schema";
import {
  confirmChannelChangeSchema as channelsConfirm,
  changeIdSchema as channelsId,
} from "@/app/(channels)/lib/channels.schema";
import {
  confirmConnectorChangeSchema as integrationsConfirm,
  changeIdSchema as integrationsId,
} from "@/app/(integrations)/lib/connectors.schema";
import {
  confirmGoogleChangeInputSchema as googleConfirm,
  googleChangeIdInputSchema as googleId,
} from "@/app/(google)/lib/google.schema";
import {
  confirmDriveChangeInputSchema as driveConfirm,
  driveChangeIdInputSchema as driveId,
} from "@/app/(drive)/lib/drive.schema";
import {
  confirmExitInputSchema as exitConfirm,
  cancelExitInputSchema as exitId,
} from "@/app/(mitm)/lib/exit.schema";
import {
  confirmKillSchema as kill_switchConfirm,
  changeIdSchema as kill_switchId,
} from "@/app/(kill)/lib/kill-switch.schema";
import {
  confirmWebSearchChangeSchema as web_searchConfirm,
  webSearchChangeIdSchema as web_searchId,
} from "@/app/(web-search)/lib/web-search.schema";
import {
  confirmBackupChangeSchema as backupsConfirm,
  backupChangeIdSchema as backupsId,
} from "@/app/(backups)/lib/backups.schema";
import { confirmUpdateSchema as agent_updateConfirm, updateChangeIdSchema as agent_updateId } from "@/app/(agents)/lib/agent-update.schema";
import { confirmUpdateAllSchema } from "@/app/(vm)/lib/update-all.schema";
import { confirmFirewallUpdateSchema as firewall_updateConfirm, firewallUpdateChangeIdSchema as firewall_updateId } from "@/app/(mitm)/lib/firewall-update.schema";
import { confirmTailscaleChangeSchema as tailscaleConfirm, changeIdSchema as tailscaleId } from "@/app/(tailscale)/lib/tailscale.schema";
import { confirmDeviceChangeSchema as macConfirm, changeIdSchema as macId } from "@/app/(mac)/lib/mac.schema";
import { meetingsCodeInput } from "@/app/(meetings)/lib/meetings.schema";
import { checkCodeInputSchema } from "@/app/(templates)/lib/template-check.schema";
import { brainConfirmInput as brainConfirm, brainChangeInput as brainId } from "@/app/(brain)/lib/brain.schema";
import { teamChatConfirmSchema as team_chatConfirm, teamChatChangeSchema as team_chatId } from "@/app/(mitm)/lib/team-chat.schema";
import { phoneConfirm, phoneChangeId as phoneId } from "@/app/(phone)/lib/phone.schema";
import { confirmWebhookSchema as webhooksConfirm, webhookChangeIdSchema as webhooksId } from "@/app/(webhooks)/lib/webhooks.schema";
import { doctorConfirmSchema } from "@/app/(doctor)/lib/doctor.schema";
import { autoUpdateConfirmSchema as auto_updateConfirm, autoUpdateChangeSchema as auto_updateId } from "@/app/(vm)/lib/auto-update.schema";
import {
  emailConfirm,
  emailChangeId as emailId,
} from "@/app/(email)/lib/email-rules.schema";
import {
  contentConfirm,
  contentChangeId as contentId,
} from "@/app/(security)/lib/content-rules.schema";
import { appRulesConfirm as appsConfirm, appRulesChangeId as appsId } from "@/app/(security)/lib/app-rules.schema";
import { autoApproveConfirm as autoConfirm, autoApproveChangeId as autoId } from "@controlclaw/console-ui/lib/auto-approve-schema";
import {
  loginConfirm as loginsConfirm,
  loginChangeId as loginsId,
} from "@/app/(user)/lib/logins.schema";
import {
  secretConfirm as secretsConfirm,
  secretChangeId as secretsId,
} from "@/app/(user)/lib/secrets.schema";

const areaSchema = z.enum([
  "models",
  "channels",
  "integrations",
  "mcp_servers",
  "google",
  "drive",
  "exit",
  "kill_switch",
  "web_search",
  "backups",
  "email",
  "content",
  "apps",
  "auto",
  "logins",
  "secrets",
  "agent_update",
  "update_all",
  "auto_update",
  "doctor",
  "firewall_update",
  "tailscale",
  "mac",
  "webhooks",
  "brain",
  "team_chat",
  "phone",
  "meetings",
  "template_check",
]);
const permissions: Record<z.infer<typeof areaSchema>, Permission> = {
  models: "manageLlm",
  channels: "manageChannels",
  integrations: "manageIntegrations",
  mcp_servers: "manageIntegrations",
  google: "manageIntegrations",
  drive: "manageIntegrations",
  exit: "manageFirewall",
  kill_switch: "manageKillSwitch",
  web_search: "manageLlm",
  backups: "manageBackups",
  email: "manageSecurityRules",
  content: "manageSecurityRules",
  apps: "manageSecurityRules",
  auto: "manageSecurityRules",
  logins: "manageSecretsPage",
  secrets: "manageSecretsPage",
  agent_update: "manageAgents",
  update_all: "manageAgents",
  auto_update: "manageAgents",
  doctor: "manageAgents",
  firewall_update: "manageFirewall",
  tailscale: "manageTailscale",
  mac: "manageAgentDevices",
  webhooks: "manageFirewall",
  brain: "manageAgents",
  team_chat: "manageAgents",
  phone: "manageIntegrations",
  meetings: "manageAgents",
  template_check: "manageAgents",
};
const idInput = z.object({ area: areaSchema, changeId: z.string().min(1) });
const confirmInput = z.discriminatedUnion("area", [
  modelsConfirm.extend({ area: z.literal("models") }),
  channelsConfirm.extend({ area: z.literal("channels") }),
  integrationsConfirm.extend({ area: z.literal("integrations") }),
  integrationsConfirm.extend({ area: z.literal("mcp_servers") }),
  googleConfirm.extend({ area: z.literal("google") }),
  driveConfirm.extend({ area: z.literal("drive") }),
  exitConfirm.extend({ area: z.literal("exit") }),
  kill_switchConfirm.extend({ area: z.literal("kill_switch") }),
  web_searchConfirm.extend({ area: z.literal("web_search") }),
  backupsConfirm.extend({ area: z.literal("backups") }),
  emailConfirm.extend({ area: z.literal("email") }),
  contentConfirm.extend({ area: z.literal("content") }),
  appsConfirm.extend({ area: z.literal("apps") }),
  autoConfirm.extend({ area: z.literal("auto") }),
  loginsConfirm.extend({ area: z.literal("logins") }),
  secretsConfirm.extend({ area: z.literal("secrets") }),
  agent_updateConfirm.extend({ area: z.literal("agent_update") }),
  // A whole-organization update: the batch id is the changeId.
  z.object({ area: z.literal("update_all"), changeId: confirmUpdateAllSchema.shape.batchId, code: confirmUpdateAllSchema.shape.code }),
  auto_updateConfirm.extend({ area: z.literal("auto_update") }),
  // Doctor: the session id is the changeId; the code may also be a 16-letter recovery code.
  z.object({ area: z.literal("doctor"), changeId: doctorConfirmSchema.shape.sessionId, code: doctorConfirmSchema.shape.code }),
  firewall_updateConfirm.extend({ area: z.literal("firewall_update") }),
  tailscaleConfirm.extend({ area: z.literal("tailscale") }),
  macConfirm.extend({ area: z.literal("mac") }),
  webhooksConfirm.extend({ area: z.literal("webhooks") }),
  brainConfirm.extend({ area: z.literal("brain") }),
  team_chatConfirm.extend({ area: z.literal("team_chat") }),
  phoneConfirm.extend({ area: z.literal("phone") }),
  // Meetings: one change per agent at a time, so the agent's id is the changeId.
  z.object({ area: z.literal("meetings"), changeId: z.string().min(1).max(100), code: meetingsCodeInput }),
  // Testing an agent after a template: one test per agent at a time, so the agent's id is the changeId.
  z.object({ area: z.literal("template_check"), changeId: checkCodeInputSchema.shape.vmId, code: checkCodeInputSchema.shape.code }),
]);

/** Why new meeting instructions were not written, in the words the agent's Meetings tab uses. */
const INSTRUCTIONS_FAILURE: Record<string, string> = {
  changed: "The instructions were changed on the agent since they were read. Read them again with meetings_get and save on top of those.",
  waiting: "The agent has not set up its workspace yet: it needs its first message. Try again once it has answered once.",
  no_code: "The firewall could not send a code, so the instructions were not written.",
  too_long: "The instructions are too long.",
  characters: "The instructions hold characters the agent does not take.",
  failed: "The agent did not write the instructions. Try again from the agent's Meetings tab.",
};

/** An agent's meetings change, said the way every other change is: read without calling the agent. */
async function meetingsChange(client: ToolClient, vmId: string, options: ToolCall) {
  const m = await client.meetings.status({ vmId }, options);
  return {
    id: vmId,
    vmId,
    status: m.state,
    sentVia: m.sentVia,
    attemptsLeft: m.attemptsLeft,
    expiresAt: m.expiresAt,
    ...(m.confirmationRejected ? { error: "That code was wrong. Check the message and try again; the attempts left are counted on the firewall." } : {}),
    ...(m.instructionsFailure ? { error: INSTRUCTIONS_FAILURE[m.instructionsFailure] } : {}),
  };
}

/** Confirm a change with a code: change_confirm, and change_status for a container firewall. */
async function confirmChange(client: ToolClient, input: z.infer<typeof confirmInput>, options: ToolCall) {
    switch (input.area) {
      case "models":
        return client.llm.confirm(modelsConfirm.parse(input), options);
      case "channels":
        return client.channels.confirm(channelsConfirm.parse(input), options);
      case "integrations":
        return client.integrations.confirm(
          integrationsConfirm.parse(input),
          options,
        );
      case "mcp_servers":
        return client.mcpServers.confirm(integrationsConfirm.parse(input), options);
      case "google":
        return client.google.confirmChange(
          googleConfirm.parse(input),
          options,
        );
      case "drive":
        return client.drive.confirmChange(driveConfirm.parse(input), options);
      case "exit":
        return client.exit.confirmExit(exitConfirm.parse(input), options);
      case "kill_switch":
        return client.killSwitch.confirm(
          kill_switchConfirm.parse(input),
          options,
        );
      case "web_search":
        return client.webSearch.confirm(
          web_searchConfirm.parse(input),
          options,
        );
      case "backups":
        return client.backups.confirm(backupsConfirm.parse(input), options);
      case "email":
        return client.emailRules.confirm(emailConfirm.parse(input), options);
      case "content":
        return client.contentRules.confirm(contentConfirm.parse(input), options);
      case "apps":
        return client.appRules.confirm(appsConfirm.parse(input), options);
      case "auto":
        return client.autoApprove.confirm(autoConfirm.parse(input), options);
      case "logins":
        return client.logins.confirm(loginsConfirm.parse(input), options);
      case "secrets":
        return client.secrets.confirm(secretsConfirm.parse(input), options);
      case "agent_update":
        return client.agentUpdate.confirm(agent_updateConfirm.parse(input), options);
      case "update_all":
        return client.updateAll.confirm({ batchId: input.changeId, code: input.code }, options);
      case "auto_update":
        return client.autoUpdate.confirm(auto_updateConfirm.parse(input), options);
      case "doctor":
        return client.doctor.confirm({ sessionId: input.changeId, code: input.code }, options);
      case "firewall_update":
        return client.firewallUpdate.confirm(firewall_updateConfirm.parse(input), options);
      case "tailscale":
        return client.tailscale.confirm(tailscaleConfirm.parse(input), options);
      case "mac":
        return client.mac.confirm(macConfirm.parse(input), options);
      case "webhooks":
        return client.webhooks.confirmWebhookChange(webhooksConfirm.parse(input), options);
      case "brain":
        return client.brain.confirm(brainConfirm.parse(input), options);
      case "team_chat":
        return client.teamChat.confirm(team_chatConfirm.parse(input), options);
      case "phone":
        return client.phone.confirm(phoneConfirm.parse(input), options);
      case "meetings":
        await client.meetings.change({ vmId: input.changeId, action: "confirm", code: input.code }, options);
        return meetingsChange(client, input.changeId, options);
      case "template_check":
        return client.templates.check.confirmCode({ vmId: input.changeId, code: input.code }, options);
    }
}

/** Read a change, as change_status shows it. */
async function readChange(client: ToolClient, input: z.infer<typeof idInput> & { openAuthorization: boolean }, options: ToolCall) {
    switch (input.area) {
      case "models":
        return client.llm.getChange(modelsId.parse(input), options);
      case "channels":
        return client.channels.getChange(channelsId.parse(input), options);
      case "integrations": {
        const response = await client.integrations.getChange(
          integrationsId.parse(input),
          options,
        );
        return {
          ...(changeResult(response) as object),
          sentVia: (response as { sentVia?: unknown } | null)?.sentVia,
          ...(input.openAuthorization && response?.authorizationUrl
            ? { authorizationUrl: response.authorizationUrl }
            : {}),
        };
      }
      case "mcp_servers": {
        const response = await client.mcpServers.getChange(integrationsId.parse(input), options);
        return {
          ...(changeResult(response) as object),
          sentVia: (response as { sentVia?: unknown } | null)?.sentVia,
          ...(input.openAuthorization && response?.authorizationUrl ? { authorizationUrl: response.authorizationUrl } : {}),
        };
      }
      case "google": {
        const response = await client.google.getChange(
          googleId.parse(input),
          options,
        );
        return {
          ...(changeResult(response) as object),
          sentVia: (response as { sentVia?: unknown } | null)?.sentVia,
          ...(input.openAuthorization && response?.authorizeUrl
            ? { authorizationUrl: response.authorizeUrl }
            : {}),
        };
      }
      case "drive":
        return client.drive.getChange(driveId.parse(input), options);
      case "exit":
        return client.exit.getExitChange(exitId.parse(input), options);
      case "kill_switch":
        return client.killSwitch.getChange(
          kill_switchId.parse(input),
          options,
        );
      case "web_search":
        return client.webSearch.getChange(web_searchId.parse(input), options);
      case "backups":
        return client.backups.getChange(backupsId.parse(input), options);
      case "email":
        return client.emailRules.status(emailId.parse(input), options);
      case "content":
        return client.contentRules.status(contentId.parse(input), options);
      case "apps":
        return client.appRules.status(appsId.parse(input), options);
      case "auto":
        return client.autoApprove.status(autoId.parse(input), options);
      case "logins":
        return client.logins.status(loginsId.parse(input), options);
      case "secrets":
        return client.secrets.status(secretsId.parse(input), options);
      case "agent_update":
        return client.agentUpdate.getChange(agent_updateId.parse(input), options);
      case "update_all":
        return client.updateAll.getChange({ batchId: input.changeId }, options);
      case "auto_update":
        return client.autoUpdate.getChange(auto_updateId.parse(input), options);
      case "doctor": {
        // The session is the change: its state is the status, and the code's channel is on it.
        const { session } = await client.doctor.status({ sessionId: input.changeId }, options);
        // `proposed` is a session waiting for its code: said the way every other change says it.
        return { ...session, status: session.state === "proposed" ? "awaiting_code" : session.state };
      }
      case "firewall_update":
        return client.firewallUpdate.getChange(firewall_updateId.parse(input), options);
      case "tailscale":
        return client.tailscale.getChange(tailscaleId.parse(input), options);
      case "mac":
        return client.mac.getChange(macId.parse(input), options);
      case "webhooks": {
        // Through the change fields only: the view's `revealSecret` never leaves the console.
        // `code_sent` is a change waiting for its code: said the way every other change says it.
        const change = await client.webhooks.getWebhookChange(webhooksId.parse(input), options);
        return { ...change, status: change.status === "code_sent" ? "awaiting_code" : change.status };
      }
      case "brain":
        return client.brain.change(brainId.parse(input), options);
      case "team_chat":
        return client.teamChat.getChange(team_chatId.parse(input), options);
      case "phone":
        return client.phone.getChange(phoneId.parse(input), options);
      case "meetings":
        return meetingsChange(client, input.changeId, options);
      case "template_check": {
        // The test's ask carries the change: its status, the code's channel and tries.
        const view = await client.templates.check.forAgent({ vmId: input.changeId }, options);
        const ask = view.ask;
        if (ask) return { id: input.changeId, vmId: input.changeId, status: ask.status, sentVia: ask.sentVia, attemptsLeft: ask.attemptsLeft, expiresAt: ask.expiresAt, ...(ask.error ? { error: ask.error } : {}) };
        // No request waiting: it was confirmed (the test runs or ran) or cancelled, which the view
        // cannot tell apart. Said as it is, with the newest test's state, rather than guessed.
        return { id: input.changeId, vmId: input.changeId, status: "none", message: view.last ? `No request is waiting. The newest test is ${view.last.state} (${view.last.at}).` : "No request is waiting, and the agent has no test yet." };
      }
    }
}

/** The tools' own permission is the lowest of the areas; each call checks its area's. */
const check = (area: z.infer<typeof areaSchema>, options: ToolCall) => {
  if (!hasPermission(options.memberRole, permissions[area])) forbidden();
};

/**
 * `change_status` returns the provider's authorization URL as `authorizationUrl` when
 * `openAuthorization` is set; the browser adapter opens it.
 */
export const tools = [
  catalogTool({
    name: "change_confirm",
    surfaces: PUBLIC,
    description:
      "Apply an existing change using the code provided by the human. Ask the human for their 6-digit code; never obtain or guess it yourself.",
    input: confirmInput,
    permission: "manageAgents",
    readOnly: false,
    call: async (client, input, options) => {
      check(input.area, options);
      return confirmChange(client, input, options);
    },
    select: (response) => {
      const message = (response as unknown as { message?: unknown } | null)?.message;
      return { ...(changeResult(response) as object), ...(typeof message === "string" ? { message: message.slice(0, 500) } : {}) };
    },
  }),
  catalogTool({
    name: "change_apply_without_code",
    surfaces: PUBLIC,
    description:
      "Apply a pending change that needs no code: its sentVia is \"container\", because the firewall is a container on this console's Docker. Any other change is refused here; it needs the human's code (change_confirm).",
    input: idInput,
    permission: "manageAgents",
    readOnly: false,
    call: async (client, input, options) => {
      check(input.area, options);
      const response = await readChange(client, { ...input, openAuthorization: false }, options);
      // The code the firewall answered instead of sending it (`lib/container-code.ts`). It only
      // reaches the console for a firewall on this console's Docker (`settleFirewallResult`).
      const code = containerCode((response as { sentVia?: unknown } | null)?.sentVia as string | null);
      if (!code || (response as { status?: unknown } | null)?.status !== "awaiting_code") {
        throw Object.assign(new Error("This change is not waiting without a code. If it waits for a code, ask the person for it and use change_confirm."), { code: "BAD_REQUEST" });
      }
      const confirm = confirmInput.safeParse({ area: input.area, changeId: input.changeId, code });
      if (!confirm.success) throw Object.assign(new Error("This change cannot be applied this way. Apply it in the console."), { code: "BAD_REQUEST" });
      await confirmChange(client, confirm.data, options);
      return readChange(client, { ...input, openAuthorization: false }, options);
    },
    select: (response) => ({
      ...(changeResult(response) as object),
      sentVia: safeSentVia((response as { sentVia?: unknown } | null)?.sentVia),
    }),
  }),
  catalogTool({
    name: "change_cancel",
    surfaces: PUBLIC,
    description: "Cancel an existing pending change.",
    input: idInput,
    permission: "manageAgents",
    readOnly: false,
    call: async (client, input, options) => {
      check(input.area, options);
      switch (input.area) {
        case "models":
          return client.llm.cancel(modelsId.parse(input), options);
        case "channels":
          return client.channels.cancel(channelsId.parse(input), options);
        case "integrations":
          return client.integrations.cancel(
            integrationsId.parse(input),
            options,
          );
        case "mcp_servers":
          return client.mcpServers.cancel(integrationsId.parse(input), options);
        case "google":
          return client.google.cancelChange(googleId.parse(input), options);
        case "drive":
          return client.drive.cancelChange(driveId.parse(input), options);
        case "exit":
          return client.exit.cancelExit(exitId.parse(input), options);
        case "kill_switch":
          return client.killSwitch.cancel(kill_switchId.parse(input), options);
        case "web_search":
          return client.webSearch.cancel(web_searchId.parse(input), options);
        case "backups":
          return client.backups.cancel(backupsId.parse(input), options);
        case "email":
          return client.emailRules.cancel(emailId.parse(input), options);
        case "content":
          return client.contentRules.cancel(contentId.parse(input), options);
        case "apps":
          return client.appRules.cancel(appsId.parse(input), options);
        case "auto":
          return client.autoApprove.cancel(autoId.parse(input), options);
        case "logins":
          return client.logins.cancel(loginsId.parse(input), options);
        case "secrets":
          return client.secrets.cancel(secretsId.parse(input), options);
        case "agent_update":
          return client.agentUpdate.cancel(agent_updateId.parse(input), options);
        case "update_all":
          return client.updateAll.cancel({ batchId: input.changeId }, options);
        case "auto_update":
          return client.autoUpdate.cancel(auto_updateId.parse(input), options);
        case "doctor":
          return client.doctor.stop({ sessionId: input.changeId }, options);
        case "firewall_update":
          return client.firewallUpdate.cancel(firewall_updateId.parse(input), options);
        case "tailscale":
          return client.tailscale.cancel(tailscaleId.parse(input), options);
        case "mac":
          return client.mac.cancel(macId.parse(input), options);
        case "webhooks":
          return client.webhooks.cancelWebhookChange(webhooksId.parse(input), options);
        case "brain":
          return client.brain.cancel(brainId.parse(input), options);
        case "team_chat":
          return client.teamChat.cancel(team_chatId.parse(input), options);
        case "phone":
          return client.phone.cancel(phoneId.parse(input), options);
        case "meetings":
          await client.meetings.change({ vmId: input.changeId, action: "cancel" }, options);
          return meetingsChange(client, input.changeId, options);
        case "template_check":
          return client.templates.check.cancel({ vmId: input.changeId }, options);
      }
    },
    select: (response) => changeResult(response),
  }),
  catalogTool({
    name: "change_status",
    surfaces: PUBLIC,
    description:
      "Read change status without revealing codes. sentVia says which channel the firewall sent the code to. sentVia \"container\" means the firewall is a container on this console's Docker: no code is needed; apply it with change_apply_without_code. For Google, integrations or MCP server OAuth, set openAuthorization to true to return the provider authorization URL (the browser console also opens it). Ask the human to complete consent and supply any confirmation code.",
    input: idInput.extend({ openAuthorization: z.boolean().default(false) }),
    permission: "manageAgents",
    readOnly: true,
    call: async (client, input, options) => {
      check(input.area, options);
      return readChange(client, input, options);
    },
    select: (response) => ({
      ...(changeResult(response) as object),
      // The firewall's own words for a refusal ("Press Update on the Firewall page…"), or why the
      // change failed or is stuck, when there are some.
      ...(typeof (response as { message?: unknown } | null)?.message === "string" ? { message: ((response as { message: string }).message).slice(0, 500) } : {}),
      ...(typeof (response as { error?: unknown } | null)?.error === "string" ? { error: ((response as { error: string }).error).slice(0, 500) } : {}),
      // Which channel the code went to, never the code (see `safeSentVia`).
      sentVia: safeSentVia((response as { sentVia?: unknown } | null)?.sentVia),
      ...("authorizationUrl" in (response ?? {})
        ? {
            authorizationUrl: (response as { authorizationUrl: string })
              .authorizationUrl,
          }
        : {}),
    }),
  }),
];
