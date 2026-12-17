import { pgTable, text, timestamp, uniqueIndex, boolean, integer, index, jsonb, bigint } from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { vm } from "./vm";

/**
 * An organization's brain (docs/plans/gbrain.md): the shared GBrain its agents search and save to.
 *
 * The box itself is an ordinary `vm` row with `role = 'gbrain'`; this row is the thing the console
 * talks about, and it outlives the box for the moment it takes to create or delete one. It exists
 * as its own table so that a second brain per organization is a second row later rather than a
 * redesign — but today there is one, and `brain_one_per_org` is the gate that says so.
 *
 * Status is not stored here. What the box is doing is the `vm` row's (`creating`, `initializing`,
 * `running`, `error`, `deleting`), and a copy would drift from it.
 */

export type BrainSize = "small" | "standard" | "large";

export const brain = pgTable(
  "brain",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /**
     * The box. Null for the seconds between claiming the brain and the server existing, and set to
     * null if the box row goes first; the brain row is deleted with it in the normal path.
     */
    vmId: text("vm_id").references(() => vm.id, { onDelete: "set null" }),
    name: text("name").notNull().default("Organization brain"),
    size: text("size").$type<BrainSize>().notNull(),
    /**
     * The model GBrain uses for its own calls, the nightly run and query expansion (T-217): one of
     * `BRAIN_CHAT_MODELS`, which the firewall's allow-list for the brain already takes. The brain keeps
     * its own copy; the hourly brain job sends this one again, so a rebuilt brain gets it back.
     */
    model: text("model").notNull().default("gpt-5.6-luna"),
    /** Who asked for it, for the Activity page. Not a foreign key: people leave, the record stays. */
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => ({
    // One brain per organization, for now (docs/plans/gbrain.md §1). Dropped when a second is allowed.
    onePerOrg: uniqueIndex("brain_one_per_org").on(table.organizationId),
  }),
);

/**
 * Which agents may use the brain (docs/plans/gbrain.md §5, §8). One row per (brain, agent).
 *
 * A row exists only once the firewall has applied the connection: connecting is code-gated, and
 * what is waiting for a code is a `brain_change`. The access itself lives on the brain (its gate
 * holds the token and the agent's address) and on the agent (its MCP config); this row is the
 * console's record of it, and what a disconnect or an agent's deletion undoes.
 */
export type BrainScope = "read" | "read_write";

export const brainConnection = pgTable(
  "brain_connection",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    brainId: text("brain_id")
      .notNull()
      .references(() => brain.id, { onDelete: "cascade" }),
    /** The agent's box. Its deletion takes the row (after the disconnect has been queued). */
    agentVmId: text("agent_vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    scope: text("scope").$type<BrainScope>().notNull(),
    /**
     * "Save what it learns automatically" (T-217): the agent saves short summary pages after its
     * conversations and meetings. Only acts on a Read and write connection; the agent's vm-agent holds
     * the switch, and the hourly brain job sends it again.
     */
    autoCapture: boolean("auto_capture").notNull().default(true),
    /** The address the brain's gate knows the agent by, as it was when the connection was applied. */
    agentPrivateIp: text("agent_private_ip"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [uniqueIndex("brain_connection_brain_agent").on(t.brainId, t.agentVmId)],
);

/**
 * An outside AI app on the brain's own MCP address (T-219, docs/features/brain.md "Outside AI apps"):
 * Claude, ChatGPT, Cursor, Claude Code, Codex. One row per approved sign-in.
 *
 * The row is made when a person asks (`pending`) and becomes `active` once the firewall applied it,
 * after an owner or admin typed the code. The access itself lives on the brain (its OAuth server and
 * the app's own GBrain token) and in the firewall's store; this is the console's record, and what a
 * removal undoes. Nothing secret is here: the app's tokens never leave the brain.
 */
export type BrainClientStatus = "pending" | "active";

export const brainClient = pgTable(
  "brain_client",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    brainId: text("brain_id")
      .notNull()
      .references(() => brain.id, { onDelete: "cascade" }),
    /** The app's own name, as the brain has it from its registration (at most 60 characters). */
    name: text("name").notNull(),
    /** Where the app signs in from: its redirect's host, or `cursor://` for a desktop app. */
    site: text("site"),
    scope: text("scope").$type<BrainScope>().notNull(),
    status: text("status").$type<BrainClientStatus>().notNull().default("pending"),
    /** When its access ends, if it does. Checked on the brain at every call. */
    accessExpiresAt: timestamp("access_expires_at"),
    /** The person who connected it: its calls show under them. Not a foreign key: people leave. */
    userId: text("user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("brain_client_brain_idx").on(t.brainId)],
);

/** `queued` = waiting for the firewall; `awaiting_code` = it sent a code; the rest are final. */
export type BrainChangeStatus = "queued" | "awaiting_code" | "applied" | "failed" | "expired" | "cancelled";
export type BrainChangeKind = "connect" | "rescope" | "client_connect" | "client_change";

/**
 * Connecting an agent (or widening its access), waiting on the firewall and on a code. The shape of
 * `agent_device_change`, the Mac devices' consent round trip, which this follows.
 */
export const brainChange = pgTable(
  "brain_change",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    brainId: text("brain_id")
      .notNull()
      .references(() => brain.id, { onDelete: "cascade" }),
    /** The agent, for an agent's change. Null for an outside app's (`clientId`). */
    agentVmId: text("agent_vm_id").references(() => vm.id, { onDelete: "cascade" }),
    /**
     * The outside app, for its change (T-219). Null for an agent's, and once a sign-in that never
     * went through has had its waiting row removed (the change keeps its outcome for the page).
     */
    clientId: text("client_id").references(() => brainClient.id, { onDelete: "set null" }),
    /**
     * `connect` = a new connection; `rescope` = read-only to read-and-write. For an outside app:
     * `client_connect` (its sign-in) and `client_change` (its scope or end date).
     */
    kind: text("kind").$type<BrainChangeKind>().notNull(),
    scope: text("scope").$type<BrainScope>().notNull(),
    /** An outside app's change: the end date it asks for (null: none). */
    accessExpiresAt: timestamp("access_expires_at"),
    /** The firewall's own one-line summary (also what the code message says). */
    summary: text("summary").notNull(),
    status: text("status").$type<BrainChangeStatus>().notNull().default("queued"),
    tofu: boolean("tofu").notNull().default(false),
    sentVia: text("sent_via"),
    attemptsLeft: integer("attempts_left"),
    expiresAt: timestamp("expires_at"),
    commandId: text("command_id"),
    error: text("error"),
    requestedByUserId: text("requested_by_user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("brain_change_brain_status_idx").on(t.brainId, t.status)],
);

/**
 * The brain's counts, read on the brain box every 15 minutes from GBrain's own stats
 * (docs/plans/brain-overview-charts.md): its page count and pages per GBrain type. Numbers and type
 * names only, never a page. Shipped as `brain_stats` records through the activity upload; the
 * Brain Overview's hero, "What it knows" and "Memory over 30 days" read them.
 *
 * Keyed on the brain's box, not the `brain` row: the box is what reports, and a brain whose box is
 * replaced starts a new series. The nightly job keeps 15-minute rows for 7 days, then the last row
 * of each day for a year.
 */
export const brainStat = pgTable(
  "brain_stat",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    boxId: text("box_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    /** When the box read the counts (UTC). */
    ts: timestamp("ts").notNull(),
    pageCount: integer("page_count").notNull(),
    chunkCount: integer("chunk_count").notNull(),
    /** GBrain type → pages, at most 30 entries (the rest summed into `other` on the box). */
    byType: jsonb("by_type").$type<Record<string, number>>().notNull().default({}),
    /** The volume GBrain's data is on (its encrypted disk): bytes in use and still writable. Null when unread. */
    diskUsedBytes: bigint("disk_used_bytes", { mode: "number" }),
    diskFreeBytes: bigint("disk_free_bytes", { mode: "number" }),
  },
  (table) => ({
    // The box ships at-least-once: a resent batch carries the same reading.
    boxTs: uniqueIndex("brain_stat_box_ts").on(table.boxId, table.ts),
    orgTs: index("brain_stat_org_ts_idx").on(table.organizationId, table.ts),
  }),
);
