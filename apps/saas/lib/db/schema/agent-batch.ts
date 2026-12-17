import { sql } from "drizzle-orm";
import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { organization, user } from "./auth";

/**
 * Several agents created at once from one template (`docs/features/agent-templates.md`, "Creating
 * several agents").
 *
 * Two tables because neither a queued row nor a failed one has a `vm` row to hang on: a row is
 * queued before its agent exists, and a create that fails deletes its `vm` row. The list, each
 * row's state and the retry live here.
 */

/** `running` while the worker has rows to create; `done` when every row has an end state. */
export type AgentBatchStatus = "running" | "done";

/**
 * `skipped` is decided when the batch is confirmed and never changes: a row with a problem (name
 * taken, bad subdomain, over the plan's limit) is listed with its reason, not left out.
 */
export type AgentBatchItemState = "queued" | "creating" | "created" | "failed" | "skipped";

export const agentBatch = pgTable(
  "agent_batch",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /**
     * Who pressed Confirm, or Retry after it. The agents are created as this person, with their
     * role read again for each one. Null once that account is deleted: the history stays, and a
     * batch that is still running stops.
     */
    createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    template: text("template").notNull(),
    /**
     * One of the organization's own templates as it was when the batch was confirmed (name, hash,
     * steps without their content). Every agent of the batch is given this version; a row whose
     * template is no longer this one is not created. Null for a system template.
     */
    templateSnapshot: jsonb("template_snapshot").$type<import("@/app/(templates)/lib/system-templates").TemplateSnapshot>(),
    /**
     * The skills for new agents as they were when the batch was confirmed (name, version, hash).
     * Every agent of the batch starts with these. Null: none, or a batch from before the directory.
     */
    skills: jsonb("skills").$type<Array<{ name: string; source: "organization" | "controlclaw"; skillId: string | null; versionId: string | null; hash: string }>>(),
    /** Chosen once for every row. Null means the recommended size in the organization's own region. */
    size: text("size"),
    location: text("location"),
    timeZone: text("time_zone"),
    /** The one apply grant of this batch (`template_apply_grant.id`), once its first agent exists. */
    grantId: text("grant_id"),
    status: text("status").$type<AgentBatchStatus>().notNull().default("running"),
    /** Set when the sweep ended a batch its worker had left. Shown on the batch page. */
    error: text("error"),
    /** When the worker last started a row. The sweep ends a running batch whose worker has gone quiet. */
    heartbeatAt: timestamp("heartbeat_at").defaultNow().notNull(),
    /** Set when an owner or admin cancelled it: rows not started then were skipped. */
    cancelledAt: timestamp("cancelled_at"),
    finishedAt: timestamp("finished_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    index("agent_batch_org_status_idx").on(t.organizationId, t.status),
    // One batch at a time for an organization. The check before the insert is a read; this is the gate.
    uniqueIndex("agent_batch_one_running_uq").on(t.organizationId).where(sql`${t.status} = 'running'`),
  ],
);

export const agentBatchItem = pgTable(
  "agent_batch_item",
  {
    id: text("id").primaryKey(),
    batchId: text("batch_id")
      .notNull()
      .references(() => agentBatch.id, { onDelete: "cascade" }),
    /** The order of the list, which is the order the rows are created in. */
    position: integer("position").notNull(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    note: text("note"),
    state: text("state").$type<AgentBatchItemState>().notNull().default("queued"),
    /** The agent, once created. No foreign key: the row still reads after the agent is deleted. */
    vmId: text("vm_id"),
    /** Why a row was skipped or failed, in words a person can read. */
    error: text("error"),
    /** Said in the dialog next to a row that was still created (its certificate may be refused). */
    warning: text("warning"),
    attempts: integer("attempts").notNull().default(0),
    startedAt: timestamp("started_at"),
    finishedAt: timestamp("finished_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("agent_batch_item_batch_idx").on(t.batchId, t.position)],
);

export type AgentBatch = typeof agentBatch.$inferSelect;
export type AgentBatchItem = typeof agentBatchItem.$inferSelect;
