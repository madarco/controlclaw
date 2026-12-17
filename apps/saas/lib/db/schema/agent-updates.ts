import { pgTable, text, timestamp, boolean, integer, index } from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { vm } from "./vm";

/**
 * Re-provisioning an agent box in place (docs/features/agent-updates.md).
 *
 * Same consent shape as a channel or model-provider change, and for the same reason: an update
 * makes the box run new code as root, so the control plane proposes it and a person confirms it
 * with a code the firewall sends over the agent's own channel. This table is only the control
 * plane's memory of that round trip — what is being pulled is decided on the box.
 */

/**
 * `running`: a machine the organization runs (BYOC) took the update after the code and has not said
 * how it went yet (`adopted.updated:<version>`). Still open: no second update starts meanwhile.
 */
export type AgentUpdateChangeStatus = "queued" | "awaiting_code" | "running" | "applied" | "failed" | "expired" | "cancelled";

/** How far the box has got, mirrored from `GET /update` on the agent. */
export type AgentUpdatePhase = "idle" | "resolving" | "installing" | "running" | "done" | "failed";

export type AgentUpdateProgress = {
  phase: AgentUpdatePhase;
  detail: string | null;
  /** The commit the box pinned itself to, once it has resolved one. */
  ref: string | null;
  at: string | null;
  reboot?: boolean;
};

export const agentUpdateChange = pgTable(
  "agent_update_change",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Always about one box, unlike a channel change. */
    vmId: text("vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    // The firewall's own one-line summary (also what the code message says).
    purpose: text("purpose").$type<"update" | "auto_enable" | "team_chat">().notNull().default("update"),
    summary: text("summary").notNull(),
    status: text("status").$type<AgentUpdateChangeStatus>().notNull().default("queued"),
    // True when the firewall applied it without a code (nobody is approved anywhere yet).
    tofu: boolean("tofu").notNull().default(false),
    // Where the code went, e.g. "telegram:Marco".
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
  (t) => [index("agent_update_change_vm_status_idx").on(t.vmId, t.status), index("agent_update_change_org_status_idx").on(t.organizationId, t.status)],
);
