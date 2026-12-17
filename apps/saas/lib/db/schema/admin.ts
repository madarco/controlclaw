import { pgTable, text, integer, jsonb, timestamp, index, boolean } from "drizzle-orm/pg-core";
import { organization } from "./auth";

/**
 * Tables owned by the system admin panel (apps/saas/docs/features/admin-panel.md). Both are
 * written only by `/admin`, by a system owner, and nothing in the customer-facing product
 * writes to them.
 */

/**
 * Per-organization limit overrides. Every column but the organization is nullable, and null
 * means "use the plan's number" — so a row with three nulls behaves exactly like no row.
 *
 * An override changes what the product ALLOWS, never what Stripe charges: the subscription
 * quantity still follows the organization's real agent count (`syncAgentBilling`).
 */
export const organizationLimitOverride = pgTable("organization_limit_override", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  /** Agents the organization may run, in place of the plan's `includedAgents`. */
  includedAgents: integer("included_agents"),
  /** Member seats shown on the billing page, in place of the plan's product metadata. */
  seats: integer("seats"),
  /** Included AI tokens a month, in place of the plan's `includedAiTokens`. Same weighted unit. */
  includedAiBudget: integer("included_ai_budget"),
  /** Why. Required by the panel on every edit; the audit row keeps its own copy. */
  note: text("note"),
  updatedBy: text("updated_by"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

/**
 * One row per write action taken in the admin panel. Deliberately holds no foreign keys: an
 * organization or a box that is later deleted must not take the record of what we did to it
 * with it.
 *
 * `before` / `after` are whole-value snapshots of what the action changed, and must never carry
 * a secret — no private keys, token hashes, CA material or provider keys. What goes in is what
 * the panel already shows on screen.
 */
export const adminAudit = pgTable(
  "admin_audit",
  {
    id: text("id").primaryKey(),
    actorUserId: text("actor_user_id").notNull(),
    /** Copied at write time, so a deleted or renamed account still reads as who did it. */
    actorEmail: text("actor_email"),
    /**
     * Their system role when they did it (`owner` or `admin`), so a later role change does not
     * rewrite history. Null on rows written before the column existed, when only an owner could
     * write.
     */
    actorRole: text("actor_role"),
    /** Dotted name of the action, e.g. `limits.set`, `agent.push_model`. */
    action: text("action").notNull(),
    organizationId: text("organization_id"),
    organizationName: text("organization_name"),
    vmId: text("vm_id"),
    vmName: text("vm_name"),
    before: jsonb("before").$type<Record<string, unknown> | null>(),
    after: jsonb("after").$type<Record<string, unknown> | null>(),
    /** What came back: `ok` when it did something, `refused` when the product said no. */
    result: text("result").$type<"ok" | "refused">().notNull().default("ok"),
    /** The one line the panel showed the operator, kept verbatim. */
    detail: text("detail"),
    note: text("note"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("admin_audit_created_idx").on(t.createdAt),
    index("admin_audit_org_idx").on(t.organizationId, t.createdAt),
    index("admin_audit_vm_idx").on(t.vmId, t.createdAt),
  ],
);

/**
 * An organization a system owner suspended from the admin panel (apps/saas/docs/features/admin-panel.md,
 * "Suspend"). While the row exists its boxes stay powered off (the billing stop), starting and creating
 * agents is refused, and its members cannot sign in to it. Unsuspending deletes the row; the audit log
 * keeps the history.
 *
 * A banned organization ("Ban") has a row of kind `banned`: everything a suspension does, plus what the ban
 * did that Unban may undo (the members it banned, the cards it blocked). Its servers were deleted.
 */
export const organizationSuspension = pgTable("organization_suspension", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  /** Why, in the operator's words. Never shown to the customer. */
  note: text("note"),
  suspendedBy: text("suspended_by"),
  kind: text("kind").$type<"suspended" | "banned">().default("suspended").notNull(),
  /** Banned only: the user accounts the ban banned, which Unban lifts. */
  bannedUserIds: jsonb("banned_user_ids").$type<string[]>().default([]).notNull(),
  /** Banned only: the card fingerprints the ban blocked, which Unban unblocks when asked. */
  blockedFingerprints: jsonb("blocked_fingerprints").$type<string[]>().default([]).notNull(),
  /** Banned only: it was suspended before the ban, so Unban leaves it suspended. */
  wasSuspended: boolean("was_suspended").default(false).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
