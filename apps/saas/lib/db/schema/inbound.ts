import { pgTable, text, boolean, jsonb, timestamp, uniqueIndex, index } from "drizzle-orm/pg-core";
import { organization } from "./auth";

export const inboundChannelSetting = pgTable(
  "inbound_channel_setting",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    channelKey: text("channel_key").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    sub: text("sub"),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    uniqueIndex("inbound_channel_setting_org_key_unq").on(t.organizationId, t.channelKey),
    index("inbound_channel_setting_org_idx").on(t.organizationId),
  ],
);

export type InboundChannelSetting = typeof inboundChannelSetting.$inferSelect;
