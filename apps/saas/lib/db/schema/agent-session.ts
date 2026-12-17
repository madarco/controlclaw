import { pgTable, text, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { organization } from "./auth";

/**
 * When each meeting and phone call of an agent started and ended (docs/plans/agent-stats.md,
 * step 3), shipped by the box's session shipper as `source: "session"` records. The Home tab's
 * timeline draws them; OpenClaw's own runs do not cover a meeting the agent only listens to.
 * Times and a kind only. Pruned with the activity log.
 */
export const agentSession = pgTable(
  "agent_session",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The agent. No FK: rows outlive a deleted box, like activity rows. */
    vmId: text("vm_id").notNull(),
    /** meeting | call */
    kind: text("kind").notNull(),
    /** The box's id for it: the meeting record's id, the call's id. */
    externalId: text("external_id").notNull(),
    startedAt: timestamp("started_at").notNull(),
    /** Null while it is going. */
    endedAt: timestamp("ended_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("agent_session_vm_kind_external_key").on(t.vmId, t.kind, t.externalId),
    index("agent_session_org_vm_started_idx").on(t.organizationId, t.vmId, t.startedAt),
  ],
);

export type AgentSession = typeof agentSession.$inferSelect;
