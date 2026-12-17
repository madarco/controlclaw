import { pgTable, text, boolean, integer, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { organization } from "./auth";
import { vm } from "./vm";
import type {
  ConnectorAssignmentState,
  ConnectorAuthType,
  ConnectorChangeKind,
  ConnectorChangeStatus,
  ConnectorConnectionState,
} from "@controlclaw/console-ui/lib/connector-states";

export type { ConnectorAssignmentState, ConnectorAuthType, ConnectorChangeKind, ConnectorChangeStatus, ConnectorConnectionState };

/**
 * App integrations (apps/saas/docs/features/integrations.md): the organization's connected app
 * accounts and which agent may use which.
 *
 * The control plane never stores an app credential, and unlike channels and model providers it
 * does not even keep a hint of one. A key or an OAuth client secret passes through once,
 * encrypted inside the firewall command that carries it (`firewall_command.payload_ciphertext`,
 * wiped when the firewall picks it up), and then lives only inside OpenConnector's own encrypted
 * store on the firewall box. What is kept here is what the console shows: which apps are
 * connected, the provider-side account label the runtime read back, which agents hold them, and
 * the history of confirmed changes.
 *
 * The other thing the control plane never holds is a runtime token. Each agent's token is minted
 * on the firewall and pushed to that agent's box; nothing here can mint one or read one, so a
 * compromised control plane cannot call an app on its own behalf.
 */

export const connectorConnection = pgTable(
  "connector_connection",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /**
     * OpenConnector's stable, opaque connection id — what an agent token's `allowedConnections`
     * grants. Null until the firewall reports it back (a connect still in flight, or an OAuth
     * authorization the person has not finished).
     */
    runtimeId: text("runtime_id"),
    /** The alias a caller names to select this connection (MCP `connectionName`, `/v1` `alias`). */
    runtimeAlias: text("runtime_alias"),
    /** OpenConnector's provider id, e.g. `github`, `notion`, `postgresql`. */
    service: text("service").notNull(),
    authType: text("auth_type").$type<ConnectorAuthType>().notNull(),
    /** What the person called it. */
    label: text("label"),
    /** The provider-side account the credential belongs to, as the runtime validated it. */
    accountLabel: text("account_label"),
    state: text("state").$type<ConnectorConnectionState>().notNull().default("pending"),
    /** The runtime's own word for a connection that needs attention, e.g. `reauth_required`. */
    runtimeState: text("runtime_state"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    uniqueIndex("connector_connection_org_runtime").on(t.organizationId, t.runtimeId),
    index("connector_connection_org_idx").on(t.organizationId),
    index("connector_connection_org_service_idx").on(t.organizationId, t.service),
  ],
);

export const connectorAssignment = pgTable(
  "connector_assignment",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    vmId: text("vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connectorConnection.id, { onDelete: "cascade" }),
    state: text("state").$type<ConnectorAssignmentState>().notNull().default("pending"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    uniqueIndex("connector_assignment_vm_connection").on(t.vmId, t.connectionId),
    index("connector_assignment_org_idx").on(t.organizationId),
  ],
);

export const connectorChange = pgTable(
  "connector_change",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Set for agent-level changes (assign, unassign). */
    vmId: text("vm_id").references(() => vm.id, { onDelete: "set null" }),
    connectionId: text("connection_id").references(() => connectorConnection.id, { onDelete: "set null" }),
    service: text("service").notNull(),
    kind: text("kind").$type<ConnectorChangeKind>().notNull(),
    /** The firewall's own one-line summary (also what the code message says). */
    summary: text("summary").notNull(),
    status: text("status").$type<ConnectorChangeStatus>().notNull().default("queued"),
    tofu: boolean("tofu").notNull().default(false),
    sentVia: text("sent_via"),
    attemptsLeft: integer("attempts_left"),
    expiresAt: timestamp("expires_at"),
    commandId: text("command_id"),
    /**
     * OAuth only. `oauthState` is the state handle the firewall's runtime minted: the control
     * plane keeps it solely to route an incoming `/oauth/callback` back to the right
     * organization. It is not a credential — the code that arrives with it is worthless without
     * the PKCE verifier and the client secret, which never leave the firewall.
     */
    oauthState: text("oauth_state"),
    oauthUrl: text("oauth_url"),
    oauthRequestId: text("oauth_request_id"),
    error: text("error"),
    requestedByUserId: text("requested_by_user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    index("connector_change_org_status_idx").on(t.organizationId, t.status),
    index("connector_change_vm_idx").on(t.vmId, t.createdAt),
    uniqueIndex("connector_change_oauth_state").on(t.oauthState),
  ],
);

export const connectorConnectionRelations = relations(connectorConnection, ({ many }) => ({
  assignments: many(connectorAssignment),
}));

export const connectorAssignmentRelations = relations(connectorAssignment, ({ one }) => ({
  vm: one(vm, { fields: [connectorAssignment.vmId], references: [vm.id] }),
  connection: one(connectorConnection, { fields: [connectorAssignment.connectionId], references: [connectorConnection.id] }),
}));

export const connectorChangeRelations = relations(connectorChange, ({ one }) => ({
  vm: one(vm, { fields: [connectorChange.vmId], references: [vm.id] }),
  connection: one(connectorConnection, { fields: [connectorChange.connectionId], references: [connectorConnection.id] }),
}));
