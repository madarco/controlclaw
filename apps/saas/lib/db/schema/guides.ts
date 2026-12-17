import { pgTable, text, timestamp, boolean, integer, jsonb, pgEnum } from "drizzle-orm/pg-core";
import { organization, user, team } from "./auth";
import { relations } from "drizzle-orm";
import { workspace } from "./workbench";

// Enum for guide visibility
export const guideVisibilityEnum = pgEnum("guide_visibility", ["private", "public"]);

// Table for storing guides
export const guide = pgTable("guide", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  description: text("description"),
  content: text("content").notNull(),
  visibility: guideVisibilityEnum("visibility").notNull().default("private"),
  authorId: text("author_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  tags: text("tags").array(),
  usageCount: integer("usage_count").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").notNull(),
});

// Table for workspace-guide associations
export const workspaceGuide = pgTable("workspace_guide", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => workspace.id, { onDelete: "cascade" }),
  guideId: text("guide_id")
    .notNull()
    .references(() => guide.id, { onDelete: "cascade" }),
  isEnabled: boolean("is_enabled").notNull().default(true),
  order: integer("order").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").notNull(),
});

// Add relations for the tables
export const guideRelations = relations(guide, ({ one, many }) => ({
  author: one(user, {
    fields: [guide.authorId],
    references: [user.id],
  }),
  organization: one(organization, {
    fields: [guide.organizationId],
    references: [organization.id],
  }),
  workspaceGuides: many(workspaceGuide),
}));

export const workspaceGuideRelations = relations(workspaceGuide, ({ one }) => ({
  workspace: one(workspace, {
    fields: [workspaceGuide.workspaceId],
    references: [workspace.id],
  }),
  guide: one(guide, {
    fields: [workspaceGuide.guideId],
    references: [guide.id],
  }),
}));
