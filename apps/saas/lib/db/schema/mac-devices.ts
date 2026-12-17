import { pgTable, text, timestamp, boolean, integer, index } from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { vm } from "./vm";

/**
 * Approving the devices that may drive an agent from outside the console — the OpenClaw Mac app,
 * over the owner's own tailnet (`apps/saas/docs/features/mac-app.md`).
 *
 * There is no table for the devices themselves. OpenClaw's gateway owns that list (its
 * `device_pairing_pending` / `device_pairing_paired` tables on the box) and the console reads it
 * live through the vm-agent. Keeping a second copy here would be a cache that is wrong exactly
 * when it matters: a device the owner removed on the box would still read as approved in the
 * console, and the console's list is what an owner uses to decide whether to revoke something.
 *
 * What IS kept is the confirmation-code round trip, because that is ours: approving a device hands
 * it operator control of the agent, so it goes through the organisation's firewall and needs a
 * 6-digit code the same way a Tailscale join does. One row per approve/reject/remove.
 */

export type DeviceChangeKind = "approve" | "reject" | "remove";
/** `queued` = waiting for the firewall; `awaiting_code` = it sent a code; the rest are final. */
export type DeviceChangeStatus = "queued" | "awaiting_code" | "applied" | "failed" | "expired" | "cancelled";

export const agentDeviceChange = pgTable(
  "agent_device_change",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Always about one box: a device is paired with one agent's gateway. */
    vmId: text("vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    kind: text("kind").$type<DeviceChangeKind>().notNull(),
    /**
     * OpenClaw's own id for the thing being changed — a pending request id for approve/reject, a
     * device id for remove. Opaque here; the box is the only thing that resolves it.
     */
    targetId: text("target_id").notNull(),
    /**
     * What the device called itself when the change was started, so the history still reads as
     * "Marco's MacBook Pro" after the device is gone and the box can no longer be asked.
     */
    targetLabel: text("target_label"),
    /** The firewall's own one-line summary (also what the code message says). */
    summary: text("summary").notNull(),
    status: text("status").$type<DeviceChangeStatus>().notNull().default("queued"),
    /** True when the firewall applied it without a code (nobody is approved on any channel yet). */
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
  (t) => [index("agent_device_change_vm_status_idx").on(t.vmId, t.status), index("agent_device_change_org_status_idx").on(t.organizationId, t.status)],
);
