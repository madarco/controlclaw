import { pgTable, text, integer, boolean, timestamp, primaryKey, index } from "drizzle-orm/pg-core";
import { organization } from "./auth";

/**
 * Team chat's counts (docs/plans/team-chat-overview-charts.md), shipped by the firewall as
 * `teamchat_stats` records every 5 minutes. Counts, channel names and agent ids only: no message
 * text reaches the console. The vm ids carry no foreign key on purpose: a record about an agent
 * deleted since must still be taken, or the firewall would resend its batch forever. Queries join
 * to `vm` and drop what no longer exists.
 */

/** One channel in one 5-minute interval. Kept 90 days. */
export const teamChatStat = pgTable(
  "team_chat_stat",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    intervalStart: timestamp("interval_start").notNull(),
    channelId: text("channel_id").notNull(),
    channelName: text("channel_name").notNull(),
    peopleMsgs: integer("people_msgs").notNull().default(0),
    agentMsgs: integer("agent_msgs").notNull().default(0),
    files: integer("files").notNull().default(0),
    mentions: integer("mentions").notNull().default(0),
    answered: integer("answered").notNull().default(0),
    replyMsMedian: integer("reply_ms_median"),
    replyN: integer("reply_n").notNull().default(0),
  },
  // The second index is the nightly prune's: the primary key starts with the organization.
  (t) => [primaryKey({ columns: [t.organizationId, t.intervalStart, t.channelId] }), index("team_chat_stat_interval_idx").on(t.intervalStart)],
);

/** How often one agent @mentioned another in a channel, in one interval. Kept 90 days. */
export const teamChatPair = pgTable(
  "team_chat_pair",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    intervalStart: timestamp("interval_start").notNull(),
    fromVmId: text("from_vm_id").notNull(),
    toVmId: text("to_vm_id").notNull(),
    channelId: text("channel_id").notNull(),
    count: integer("count").notNull(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.intervalStart, t.fromVmId, t.toVmId, t.channelId] }), index("team_chat_pair_interval_idx").on(t.intervalStart)],
);

/** The channel list as the firewall last reported it; rows it no longer lists are deleted. */
export const teamChatChannel = pgTable(
  "team_chat_channel",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    channelId: text("channel_id").notNull(),
    name: text("name").notNull(),
    /** Everyone in the workspace for a public channel; null when ClickClack does not say. */
    members: integer("members"),
    archived: boolean("archived").notNull().default(false),
    lastMessageAt: timestamp("last_message_at"),
    /** The interval of the record that wrote it, so a late resend never overwrites a newer list. */
    reportedAt: timestamp("reported_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.channelId] })],
);
