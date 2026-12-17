import { pgTable, text, boolean, jsonb, timestamp, uniqueIndex, index } from "drizzle-orm/pg-core";
import { organization } from "./auth";

export const integrationSetting = pgTable(
  "integration_setting",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    integrationKey: text("integration_key").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    uniqueIndex("integration_setting_org_key_unq").on(t.organizationId, t.integrationKey),
    index("integration_setting_org_idx").on(t.organizationId),
  ],
);

export type IntegrationSetting = typeof integrationSetting.$inferSelect;
