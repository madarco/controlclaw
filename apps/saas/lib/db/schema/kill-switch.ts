import { pgTable, text, timestamp, boolean, integer, index, uniqueIndex } from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { vm } from "./vm";

/**
 * The kill switch — the emergency stop (`apps/saas/docs/features/kill-switch.md`).
 *
 * Nothing here enforces anything. The lockdown lives on the organisation's firewall, in an
 * encrypted store the control plane cannot read or write, and the firewall re-applies it from
 * there after every reboot and every update. These tables are the console's half: what the
 * organisation asked for, who asked, what the firewall said back, and what to show while a stop is
 * on. A row saying "stopped" with a firewall that never took the command is a *drift*, and the
 * heartbeat reconcile is what notices.
 */

/** One row per organisation: is the whole organisation stopped, and since when. */
export const killSwitch = pgTable("kill_switch", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  /** True while the org-wide emergency stop is on. */
  engaged: boolean("engaged").notNull().default(false),
  engagedAt: timestamp("engaged_at"),
  engagedByUserId: text("engaged_by_user_id"),
  releasedAt: timestamp("released_at"),
  releasedByUserId: text("released_by_user_id"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

/**
 * `off` — running normally. `engaging` / `releasing` — the firewall has the command and has not
 * answered. `on` — cut off. `failed` — neither the firewall nor the fallback could be made to
 * take, which is the one state that needs a person; the console says so in red rather than
 * claiming an agent is stopped when it is not.
 */
export type AgentKillState = "off" | "engaging" | "on" | "releasing" | "failed";

/**
 * How an agent is actually being held. `firewall` is the real one — the org firewall's own
 * lockdown flag. `cloud_firewall` is the fallback for a firewall that could not be reached: the
 * agent's Hetzner Cloud Firewall, narrowed to the disk-unlock port and the console's inbound
 * ports, applied from outside the box so a compromised agent cannot undo it either.
 */
export type KillEnforcement = "firewall" | "cloud_firewall";

export const agentKillSwitch = pgTable(
  "agent_kill_switch",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    vmId: text("vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    state: text("state").$type<AgentKillState>().notNull().default("off"),
    /** Which control put this agent here: the org-wide Stop everything, or its own Stop. */
    source: text("source").$type<"org" | "agent">().notNull().default("agent"),
    enforcement: text("enforcement").$type<KillEnforcement>(),
    /** Whether the box confirmed OpenClaw is no longer running. False is shown, not hidden. */
    openclawStopped: boolean("openclaw_stopped").notNull().default(false),
    engagedAt: timestamp("engaged_at"),
    engagedByUserId: text("engaged_by_user_id"),
    releasedAt: timestamp("released_at"),
    releasedByUserId: text("released_by_user_id"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [uniqueIndex("agent_kill_switch_vm").on(t.vmId), index("agent_kill_switch_org_idx").on(t.organizationId, t.state)],
);

export type KillChangeKind = "engage" | "release";
/** `queued` = waiting for the firewall; `awaiting_code` = it sent a code; the rest are final. */
export type KillChangeStatus = "queued" | "awaiting_code" | "applied" | "failed" | "expired" | "cancelled";

/**
 * One round trip with the firewall. Engaging goes straight to `applied` (it restricts, so it needs
 * no code); releasing stops at `awaiting_code` unless nobody is approved anywhere.
 */
export const killSwitchChange = pgTable(
  "kill_switch_change",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Null on an org-wide change. */
    vmId: text("vm_id").references(() => vm.id, { onDelete: "cascade" }),
    scope: text("scope").$type<"org" | "agent">().notNull(),
    kind: text("kind").$type<KillChangeKind>().notNull(),
    /** The firewall's own one-line summary (also what the code message says). */
    summary: text("summary").notNull(),
    status: text("status").$type<KillChangeStatus>().notNull().default("queued"),
    /** True when the firewall applied a release without a code (nobody is approved anywhere). */
    tofu: boolean("tofu").notNull().default(false),
    /** Where the code went, e.g. "telegram:Marco". */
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
  (t) => [index("kill_switch_change_org_status_idx").on(t.organizationId, t.status), index("kill_switch_change_vm_idx").on(t.vmId, t.status)],
);

export type KillSwitch = typeof killSwitch.$inferSelect;
export type AgentKillSwitch = typeof agentKillSwitch.$inferSelect;
export type KillSwitchChange = typeof killSwitchChange.$inferSelect;
