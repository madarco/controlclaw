import { pgTable, text, timestamp, boolean, integer, jsonb, pgEnum, uniqueIndex, foreignKey, primaryKey } from "drizzle-orm/pg-core";
import { organization, user, team } from "./auth";
import { relations } from "drizzle-orm";
import { workspaceGuide } from "./guides";

export const workspace = pgTable("workspace", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  teamId: text("team_id").references(() => team.id, { onDelete: "cascade" }),
  projectId: text("project_id"),
  title: text("title"),
  /* Multiple in case of versions: */
  activeSandboxId: text("active_sandbox_id"),
  sharedFrom: text("shared_from"),
  password: text("password"),
  archived: boolean("archived").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").notNull(),
});

export const workspaceRelations = relations(workspace, ({ one, many }) => ({
  parent: one(workspace, {
    fields: [workspace.sharedFrom],
    references: [workspace.id],
  }),
  activeSandbox: one(sandbox, {
    fields: [workspace.activeSandboxId],
    references: [sandbox.id],
  }),
  chats: many(chat),
  guides: many(workspaceGuide),
}));

export const sandbox = pgTable("sandbox", {
  id: text("id").primaryKey(),
  number: integer("number").notNull().default(1),
  title: text("title"),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => workspace.id, { onDelete: "cascade" }),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  externalId: text("external_id").notNull(),
  password: text("password").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").notNull(),
});

export const sandboxRelations = relations(sandbox, ({ one }) => ({
  workspace: one(workspace, {
    fields: [sandbox.workspaceId],
    references: [workspace.id],
  }),
}));

export const chat = pgTable("chat", {
  id: text("id").primaryKey(),
  chatId: text("chat_id").notNull(),
  workspaceId: text("workspace_id")
    .notNull()
    .references(() => workspace.id, { onDelete: "cascade" }),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  title: text("title"),
  ip: text("ip"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").notNull(),
});

export const chatRelations = relations(chat, ({ one }) => ({
  workspace: one(workspace, {
    fields: [chat.workspaceId],
    references: [workspace.id],
  }),
}));

// Enum for message roles
export const messageRoleEnum = pgEnum("message_role", ["system", "user", "assistant", "data"]);

export const chatMessage = pgTable(
  "chat_message",
  {
    id: text("id").primaryKey(),
    messageId: text("message_id").notNull(),
    chatId: text("chat_id")
      .notNull()
      .references(() => chat.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    role: messageRoleEnum("role").notNull(),
    content: text("content").notNull(),
    reasoning: text("reasoning"),
    data: jsonb("data"),
    annotations: jsonb("annotations").$type<any[]>(),
    // AI SDK v4 `ToolInvocation` objects from the template's chat. The SDK dropped the type in v5
    // and nothing reads the column now, so it is typed as what it is: opaque JSON.
    toolInvocations: jsonb("tool_invocations").$type<unknown[] | undefined>(),
    attachments: jsonb("attachments").$type<
      {
        name?: string;
        contentType?: string;
        url: string;
      }[]
    >(),
    parts: jsonb("parts").$type<any[] | undefined>(),
    tokenCount: integer("token_count").notNull().default(0),
    costInputTokens: integer("cost_input_tokens").notNull().default(0),
    costOutputTokens: integer("cost_output_tokens").notNull().default(0),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at"),
  },
  (table) => ({
    unique_message: uniqueIndex().on(table.organizationId, table.chatId, table.messageId),
  }),
);

export const chatMessageRelations = relations(chatMessage, ({ one }) => ({
  chat: one(chat, {
    fields: [chatMessage.chatId],
    references: [chat.id],
  }),
  organization: one(organization, {
    fields: [chatMessage.organizationId],
    references: [organization.id],
  }),
}));
