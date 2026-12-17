import { pgTable, text, timestamp, integer, boolean, index, uniqueIndex } from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";
import { organization } from "./auth";
import { vm } from "./vm";

/**
 * One attempt at changing an agent's machine size (`docs/features/agent-sizes-and-locations.md`,
 * "Changing size later").
 *
 * A row rather than a pair of columns on `vm`, for the same reason `vm_snapshot` and
 * `agent_update_change` are rows: the operation outlives the request that asked for it, it can fail
 * in the middle, and the answer to "what happened the last time somebody tried" is worth keeping
 * after the box is running again. The durable half is an Inngest function
 * (`app/(vm)/lib/inngest/resize.ts`) that reads this row on every step.
 *
 * `fromServerType` / `fromRamGb` are what to put back on a rollback. They are written before the
 * first Hetzner call, because after it the `vm` row may already have been changed and the only
 * other copy of "what this box used to be" would be the provider's.
 */
export type VmResizeStatus = "running" | "done" | "failed";

export const vmResize = pgTable(
  "vm_resize",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    vmId: text("vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    status: text("status").$type<VmResizeStatus>().notNull().default("running"),
    /** The size tier asked for, and the one the box was on. Both are `BoxSizeId`. */
    fromSize: text("from_size").notNull(),
    toSize: text("to_size").notNull(),
    fromServerType: text("from_server_type").notNull(),
    fromRamGb: integer("from_ram_gb").notNull(),
    /** The disk the box had when the resize started — the number the disk rule is checked against. */
    fromDiskGb: integer("from_disk_gb"),
    /** The type Hetzner accepted. Null until one does, and on a resize that never got that far. */
    toServerType: text("to_server_type"),
    /**
     * How long the box was down, in seconds, measured from the shutdown call to OpenClaw answering
     * again. The number the PR and the docs quote, and the only way to tell an honest "a few
     * minutes" from a hopeful one.
     */
    downtimeSeconds: integer("downtime_seconds"),
    /** Why it failed, in the words the customer is shown. Null while running and on success. */
    error: text("error"),
    /** True when the box was put back on its old type after a failure. */
    rolledBack: boolean("rolled_back").notNull().default(false),
    requestedByUserId: text("requested_by_user_id"),
    startedAt: timestamp("started_at").defaultNow().notNull(),
    finishedAt: timestamp("finished_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    /**
     * **One resize at a time per agent**, enforced by the database rather than by a read-then-write.
     * The console's own check is a friendlier error; this is the one that cannot be raced by two
     * tabs, and the insert failing with a unique violation is a refusal, not a bug.
     */
    uniqueIndex("vm_resize_one_running_per_vm")
      .on(t.vmId)
      .where(sql`${t.status} = 'running'`),
    index("vm_resize_vm_idx").on(t.vmId, t.createdAt),
  ],
);

export const vmResizeRelations = relations(vmResize, ({ one }) => ({
  vm: one(vm, { fields: [vmResize.vmId], references: [vm.id] }),
}));
