import { pgTable, text, timestamp, boolean } from "drizzle-orm/pg-core";
import { organization, user } from "./auth";

export const githubInstall = pgTable("github_install", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  installationId: text("installation_id").notNull().unique(),
  createdAt: timestamp("created_at").notNull(),
  updatedAt: timestamp("updated_at").notNull(),
});
