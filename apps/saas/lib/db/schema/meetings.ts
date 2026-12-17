import { integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import type { MeetingPolicy } from "@controlclaw/meetings";
import { organization } from "./auth";
import { firewallCommand, vm } from "./vm";

/** Settings only. This table must never contain meeting links, call IDs or content. */
export const agentMeetings = pgTable("agent_meetings", {
  vmId: text("vm_id")
    .primaryKey()
    .references(() => vm.id, { onDelete: "cascade" }),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  desired: jsonb("desired").$type<MeetingPolicy>().notNull(),
  applied: jsonb("applied").$type<MeetingPolicy>(),
  revision: integer("revision").notNull().default(0),
  changeId: text("change_id"),
  commandId: text("command_id").references(() => firewallCommand.id, {
    onDelete: "set null",
  }),
  state: text("state").notNull().default("disabled"),
  sentVia: text("sent_via"),
  /**
   * New meeting instructions and the version they replace (`{ text, version }`, encrypted), kept
   * only while the change that carries them waits for its code or for the firewall's answer
   * (console-v3 unit 11). The agent's AGENTS.md stays the source; the console reads it from there.
   */
  pendingInstructions: text("pending_instructions_ciphertext"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
