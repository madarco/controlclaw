import { pgTable, text, timestamp, boolean, integer, index, uniqueIndex } from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { vm } from "./vm";

/**
 * Updating a whole organization in one go (`docs/features/agent-updates.md`, T-100).
 *
 * Pressing Update on the firewall and then on each agent works, and it is what an owner with three
 * agents actually did: four proposals, four codes, and a wait between each because a box has to
 * finish before the next one can start. These two tables are one batch instead — one confirmation
 * code covering a named set of boxes, then a durable workflow that runs the firewall first and the
 * agents after it.
 *
 * The consent round trip is NOT reused from `agent_update_change`. That table is per box and every
 * read of it (`openChange`, `firewallRunState`, the recovery guard) is scoped by `vm_id`; a row
 * standing for five boxes would have to name one of them and would then be picked up by that box's
 * own page as its pending update. So the batch keeps its own copy of the same six consent
 * fields — status, tofu, sentVia, attemptsLeft, expiresAt, error — which is what `useFirewallChange`
 * on the client needs and nothing more.
 *
 * What IS reused is `agent_update_change` for the per-box runs: when the batch starts a box, it
 * writes an ordinary `applied` row for that box. Every existing read then works unchanged — the
 * agent page's "Updating… started 14:32", the firewall's own run state, the guard that withholds
 * a reboot mid-run — and the Activity feed gets the per-box lines it already knows how to draw.
 */

/** Where the batch's one confirmation code has got to. Mirrors `AgentUpdateChangeStatus`. */
export type UpdateBatchStatus =
  | "queued"
  | "awaiting_code"
  | "running"
  | "done"
  | "failed"
  | "expired"
  | "cancelled";

/**
 * What one box in the batch is doing.
 *
 * `skipped` is decided when the batch is planned and never changes: a locked, kill-switched,
 * stopped or resizing box is listed with its reason rather than quietly left out, because a list
 * that silently omits a box is how an owner comes to believe it was updated.
 *
 * `current` is the same idea for a box that has nothing to install.
 */
export type UpdateBatchItemState =
  | "queued"
  | "backing_up"
  | "updating"
  | "done"
  | "failed"
  | "skipped"
  | "current";

export const updateBatch = pgTable(
  "org_update_batch",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The firewall's own one-line summary, which is also what the code message said. */
    kind: text("kind").$type<"manual" | "auto">().notNull().default("manual"),
    windowEndsAt: timestamp("window_ends_at"),
    summary: text("summary").notNull(),
    status: text("status").$type<UpdateBatchStatus>().notNull().default("queued"),
    /**
     * True when the firewall applied the batch without a code because nobody is approved anywhere
     * yet. Only ever true of a batch with no firewall row in it: the firewall has no trust-on-first
     * -use shortcut, and the batch does not invent one (`rust/bins/mitm-agent/src/core/update_all.rs`).
     */
    tofu: boolean("tofu").notNull().default(false),
    /** Where the one code went, e.g. "telegram:Marco". */
    sentVia: text("sent_via"),
    attemptsLeft: integer("attempts_left"),
    expiresAt: timestamp("expires_at"),
    commandId: text("command_id"),
    error: text("error"),
    requestedByUserId: text("requested_by_user_id"),
    /** When the code was accepted and the workflow took over. Null until then. */
    startedAt: timestamp("started_at"),
    finishedAt: timestamp("finished_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("org_update_batch_org_status_idx").on(t.organizationId, t.status)],
);

export const updateBatchItem = pgTable(
  "org_update_batch_item",
  {
    id: text("id").primaryKey(),
    batchId: text("batch_id")
      .notNull()
      .references(() => updateBatch.id, { onDelete: "cascade" }),
    vmId: text("vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    /** "mitm", "openclaw" or "gbrain", copied so a deleted box still reads sensibly in the modal. */
    role: text("role").notNull(),
    /** What to call the box, copied for the same reason. */
    name: text("name").notNull(),
    /**
     * The order the workflow runs them in: 0 for the firewall, 1 for every agent. Agents share a
     * position because they run in parallel; the firewall is alone at 0 because the agents fetch
     * their packages through it (`#183`'s update window) and must not start until it is back.
     */
    position: integer("position").notNull().default(1),
    state: text("state").$type<UpdateBatchItemState>().notNull().default("queued"),
    /** Why this box was listed but not touched. Set with `skipped`, null otherwise. */
    skipReason: text("skip_reason"),
    error: text("error"),
    /** What the box reported installed when the batch was planned, short SHA. */
    fromCommit: text("from_commit"),
    /** What the console said was on offer then. Never what the box was told to install. */
    toCommit: text("to_commit"),
    /** `fromCommit` as people read it ("1.2.0", "1 Oct build"), named when the batch was planned. */
    fromVersion: text("from_version"),
    /** `toCommit` as people read it. Null with `toCommit`. */
    toVersion: text("to_version"),
    /** The per-box `agent_update_change` row this item's run created, once it has one. */
    changeId: text("change_id"),
    startedAt: timestamp("started_at"),
    finishedAt: timestamp("finished_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    index("org_update_batch_item_batch_idx").on(t.batchId),
    // One row per box per batch. The modal's per-row Update re-reads by (batch, vm), and a second
    // row for one box would make two rows race each other through the same grant.
    uniqueIndex("org_update_batch_item_batch_vm_uq").on(t.batchId, t.vmId),
  ],
);

export type UpdateBatch = typeof updateBatch.$inferSelect;
export type UpdateBatchItem = typeof updateBatchItem.$inferSelect;
