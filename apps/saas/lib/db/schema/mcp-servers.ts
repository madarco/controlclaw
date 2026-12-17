import { pgTable, text, boolean, integer, timestamp, jsonb, index, uniqueIndex } from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";
import { organization } from "./auth";
import { vm } from "./vm";
import type { McpServerAuth, McpServerState, McpServerTool, McpServerAssignmentState, McpServerChangeKind, McpServerChangeStatus } from "@controlclaw/console-ui/lib/mcp-server-states";

export type { McpServerAuth, McpServerState, McpServerTool, McpServerAssignmentState, McpServerChangeKind, McpServerChangeStatus };

export const mcpServer = pgTable(
  "mcp_server",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The key in the agents' `mcp.servers`, and in the firewall's store. */
    name: text("name").notNull(),
    url: text("url").notNull(),
    auth: text("auth").$type<McpServerAuth>().notNull(),
    /** `header` only: which header carries the key. Never its value. */
    headerName: text("header_name"),
    /** `oauth` only: the authorization server the firewall signed in to. */
    oauthIssuer: text("oauth_issuer"),
    /** `oauth` only: who signed in, when the server said so (an `id_token`). For a person to read. */
    oauthAccount: text("oauth_account"),
    state: text("state").$type<McpServerState>().notNull().default("pending"),
    lastError: text("last_error"),
    /** What the server calls itself. */
    serverName: text("server_name"),
    tools: jsonb("tools").$type<McpServerTool[]>().notNull().default([]),
    toolsAt: timestamp("tools_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  // One live server per name: the name is the key on the firewall and in every agent's config.
  (t) => [index("mcp_server_org_idx").on(t.organizationId), uniqueIndex("mcp_server_org_name_live").on(t.organizationId, t.name).where(sql`${t.state} <> 'removed'`)],
);

export const mcpServerAssignment = pgTable(
  "mcp_server_assignment",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    vmId: text("vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    serverId: text("server_id")
      .notNull()
      .references(() => mcpServer.id, { onDelete: "cascade" }),
    state: text("state").$type<McpServerAssignmentState>().notNull().default("pending"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [uniqueIndex("mcp_server_assignment_vm_server").on(t.vmId, t.serverId), index("mcp_server_assignment_org_idx").on(t.organizationId)],
);

export const mcpServerChange = pgTable(
  "mcp_server_change",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    vmId: text("vm_id").references(() => vm.id, { onDelete: "set null" }),
    serverId: text("server_id").references(() => mcpServer.id, { onDelete: "set null" }),
    /** The server's name, kept when the server row is gone. */
    name: text("name").notNull(),
    kind: text("kind").$type<McpServerChangeKind>().notNull(),
    summary: text("summary").notNull(),
    status: text("status").$type<McpServerChangeStatus>().notNull().default("queued"),
    tofu: boolean("tofu").notNull().default(false),
    sentVia: text("sent_via"),
    attemptsLeft: integer("attempts_left"),
    expiresAt: timestamp("expires_at"),
    commandId: text("command_id"),
    /** OAuth only: the state the firewall minted, to route `/oauth/callback` back here. Not a credential. */
    oauthState: text("oauth_state"),
    oauthUrl: text("oauth_url"),
    /** When the firewall handed back the sign-in link: the sign-in's time runs from here, `createdAt` stays the change's. */
    oauthStartedAt: timestamp("oauth_started_at"),
    error: text("error"),
    requestedByUserId: text("requested_by_user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("mcp_server_change_org_status_idx").on(t.organizationId, t.status), uniqueIndex("mcp_server_change_oauth_state").on(t.oauthState)],
);

export const mcpServerRelations = relations(mcpServer, ({ many }) => ({
  assignments: many(mcpServerAssignment),
}));

export const mcpServerAssignmentRelations = relations(mcpServerAssignment, ({ one }) => ({
  vm: one(vm, { fields: [mcpServerAssignment.vmId], references: [vm.id] }),
  server: one(mcpServer, { fields: [mcpServerAssignment.serverId], references: [mcpServer.id] }),
}));

export const mcpServerChangeRelations = relations(mcpServerChange, ({ one }) => ({
  vm: one(vm, { fields: [mcpServerChange.vmId], references: [vm.id] }),
  server: one(mcpServer, { fields: [mcpServerChange.serverId], references: [mcpServer.id] }),
}));
