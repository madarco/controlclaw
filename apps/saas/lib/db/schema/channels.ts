import { pgTable, pgEnum, text, integer, boolean, jsonb, timestamp, index } from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { organization } from "./auth";
import { vm } from "./vm";
import type {
  AgentChannelBoxStatus,
  AgentChannelChangeKind,
  AgentChannelChangeStatus,
  AgentChannelMode,
  AgentChannelState,
  AgentChannelType as SharedAgentChannelType,
} from "@controlclaw/console-ui/lib/channel-states";

export type { AgentChannelState, AgentChannelMode, AgentChannelBoxStatus, AgentChannelChangeKind, AgentChannelChangeStatus };

/**
 * Messaging channels of an organization (docs/features/channels.md).
 *
 * A channel connection — a Telegram bot, a Slack app, a WhatsApp number — belongs to the
 * organization and is assigned to at most one agent at a time (`vm_id`, nullable). One agent
 * because the protocols allow one: Telegram takes a single `getUpdates` poller per token, Slack
 * Socket Mode spreads an app's events over its connections unpredictably, and a WhatsApp session
 * is bound to one device.
 *
 * The control plane never stores a channel secret: a bot token passes through once, encrypted
 * inside the firewall command that carries it (`firewall_command.payload_ciphertext`, wiped when
 * the firewall picks the command up), and then lives only in the firewall's encrypted store. What
 * is kept here is what the console shows: which connections the org has, where each is assigned, a
 * hint of the token, the last status the box reported, and the history of confirmed changes.
 *
 * The physical tables are still named `agent_channel` / `agent_channel_change` (renaming them
 * would need an interactive drizzle-kit run for no gain).
 */

export const agentChannelTypeEnum = pgEnum("agent_channel_type", ["telegram", "slack", "whatsapp"]);
export type AgentChannelType = (typeof agentChannelTypeEnum.enumValues)[number];
/** The shared views keep their own list (`AGENT_CHANNEL_TYPES`); this stops compiling when the two differ. */
export const AGENT_CHANNEL_TYPES_MATCH: [AgentChannelType] extends [SharedAgentChannelType] ? ([SharedAgentChannelType] extends [AgentChannelType] ? true : never) : never = true;

export const channelConnection = pgTable(
  "agent_channel",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The agent the connection is live on, or null while it waits in the organization. */
    vmId: text("vm_id").references(() => vm.id, { onDelete: "set null" }),
    type: agentChannelTypeEnum("type").notNull(),
    label: text("label"),
    state: text("state").$type<AgentChannelState>().notNull().default("pending"),
    // Last 4 characters of the token, so a person can tell which bot is connected. Never more.
    secretHint: text("secret_hint"),
    mode: text("mode").$type<AgentChannelMode>().notNull().default("plain"),
    boxStatus: jsonb("box_status").$type<AgentChannelBoxStatus>(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("agent_channel_org_type_idx").on(t.organizationId, t.type), index("agent_channel_org_idx").on(t.organizationId)],
);

export const channelChange = pgTable(
  "agent_channel_change",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The agent the change is about, when it is about one (assign, approve, WhatsApp login). */
    vmId: text("vm_id").references(() => vm.id, { onDelete: "cascade" }),
    /** The connection the change is about. Null once that connection is gone. */
    connectionId: text("connection_id").references(() => channelConnection.id, { onDelete: "set null" }),
    channelType: agentChannelTypeEnum("channel_type").notNull(),
    kind: text("kind").$type<AgentChannelChangeKind>().notNull(),
    // The firewall's own one-line summary of the change (also what the code message says).
    summary: text("summary").notNull(),
    status: text("status").$type<AgentChannelChangeStatus>().notNull().default("queued"),
    // True when the firewall applied it without a code (nobody is approved anywhere yet).
    tofu: boolean("tofu").notNull().default(false),
    // Where the code went, e.g. "telegram:Marco".
    sentVia: text("sent_via"),
    attemptsLeft: integer("attempts_left"),
    expiresAt: timestamp("expires_at"),
    commandId: text("command_id"),
    error: text("error"),
    requestedByUserId: text("requested_by_user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("agent_channel_change_vm_status_idx").on(t.vmId, t.status), index("agent_channel_change_org_status_idx").on(t.organizationId, t.status)],
);

export const channelConnectionRelations = relations(channelConnection, ({ one }) => ({
  vm: one(vm, { fields: [channelConnection.vmId], references: [vm.id] }),
}));

export const channelChangeRelations = relations(channelChange, ({ one }) => ({
  vm: one(vm, { fields: [channelChange.vmId], references: [vm.id] }),
  connection: one(channelConnection, { fields: [channelChange.connectionId], references: [channelConnection.id] }),
}));
