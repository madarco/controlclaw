import { pgTable, text, timestamp, jsonb, index, uniqueIndex, boolean, integer, bigint } from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { organization, user } from "./auth";

export const permissionRequest = pgTable(
  "permission_request",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    vmId: text("vm_id"),
    actorUserId: text("actor_user_id").references(() => user.id, { onDelete: "set null" }),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    detail: jsonb("detail")
      .$type<Array<[string, string]>>()
      .notNull()
      .default([]),
    /** Name of the security rule that decided it, when one did. */
    rule: text("rule"),
    /**
     * Id of the Auto approve rule that decided it, when one did: the per-rule counts key on it, so
     * a rename does not reset them (docs/plans/rule-metrics.md). Null on rows from before it.
     */
    ruleId: text("rule_id"),
    /**
     * Id of the request on the box that raised it: the proxy's permission_id (egress) or
     * `oc:<approval id>` (OpenClaw approvals). Unique per org, so a box's retries are idempotent
     * and its polls find the row.
     */
    externalId: text("external_id"),
    status: text("status").notNull().default("pending"),
    /**
     * Who settled it: `user` (a person), `rule` (an Auto approve rule, here or on the firewall),
     * `openclaw` (the box: answered in OpenClaw, or its deadline), `system` (the expiry sweep). An
     * approval the box settled is never handed back to the box as a person's (`approved_on_box`).
     * Null on rows from before it, and while pending.
     */
    resolvedBy: text("resolved_by"),
    /**
     * Requests the org's firewall raises: the agents it raised them for. The id is per scope, so
     * two agents asking for the same thing share one request. Only these agents may read it; empty
     * on requests from a firewall that does not say (older releases), which any agent of the org
     * may still read.
     */
    agentVmIds: jsonb("agent_vm_ids").$type<string[]>().notNull().default([]),
    expiresAt: timestamp("expires_at"),
    /**
     * `settings_change` only: what an agent asked for over the agent MCP, validated against the
     * console tool's own input schema (docs/plans/controlplane-mcp.md §6.3). The card's diff is
     * drawn from this, never from text the agent wrote.
     */
    proposal: jsonb("proposal").$type<Record<string, unknown>>(),
    /** When an approved `settings_change` was applied, through the approver's own procedures. */
    appliedAt: timestamp("applied_at"),
    /** Why applying an approved `settings_change` failed (the rule changed meanwhile, …). */
    applyError: text("apply_error"),
    /** A coded change the apply started, for areas whose changes need the owner's code. */
    changeId: text("change_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    index("permission_request_org_status_idx").on(t.organizationId, t.status),
    index("permission_request_org_created_idx").on(t.organizationId, t.createdAt),
    index("permission_request_org_updated_idx").on(t.organizationId, t.updatedAt),
    uniqueIndex("permission_request_org_external_id").on(t.organizationId, t.externalId),
  ],
);

export const permissionGrant = pgTable(
  "permission_grant",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    requestId: text("request_id"),
    scope: text("scope").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("permission_grant_org_idx").on(t.organizationId)],
);

export const securityRule = pgTable(
  "security_rule",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    condDisplay: text("cond_display"),
    enabled: boolean("enabled").notNull().default(true),
    locked: boolean("locked").notNull().default(false),
    priority: integer("priority").notNull().default(100),
    kinds: jsonb("kinds").$type<string[]>().notNull().default([]),
    titleLike: text("title_like"),
    /** `contains` (case-insensitive substring, the default) or `exact` (whole title, case-insensitive). */
    titleMatch: text("title_match").notNull().default("contains"),
    vmId: text("vm_id"),
    effect: text("effect").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("security_rule_org_enabled_priority_idx").on(t.organizationId, t.enabled, t.priority)],
);

/**
 * The console's copy of an organization's Auto approve rules, once its firewall keeps them
 * (docs/features/security-rules.md). `security_rule` holds the copied list; this row says which list
 * that is. A list is copied only when its version (the firewall's, higher after every change) is
 * higher than `version`, so an older answer arriving later never writes over a newer one.
 * `seededAt`: when the firewall was sent the console's rules as its seed; from then the console
 * changes them through the firewall.
 */
export const autoApproveCopy = pgTable("auto_approve_copy", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  version: bigint("version", { mode: "number" }).notNull().default(0),
  seededAt: timestamp("seeded_at"),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const permissionRequestRelations = relations(permissionRequest, ({ one }) => ({
  organization: one(organization, {
    fields: [permissionRequest.organizationId],
    references: [organization.id],
  }),
}));

export type PermissionRequest = typeof permissionRequest.$inferSelect;
export type PermissionGrant = typeof permissionGrant.$inferSelect;
export type SecurityRule = typeof securityRule.$inferSelect;
