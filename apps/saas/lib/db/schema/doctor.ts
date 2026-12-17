import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  timestamp,
  integer,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { vm } from "./vm";
import type { DoctorKind } from "./doctor-kinds";

export type DoctorState = "proposed" | "running" | "ended" | "failed";
export type DoctorCli = "claude" | "codex" | "pi";
export type { DoctorKind } from "./doctor-kinds";
export const doctorSession = pgTable(
  "doctor_session",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    vmId: text("vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    firewallVmId: text("firewall_vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    kind: text("kind").$type<DoctorKind>().notNull().default("repair-agent"),
    cli: text("cli").$type<DoctorCli>().notNull(),
    credentialId: text("credential_id").notNull(),
    model: text("model").notNull(),
    state: text("state").$type<DoctorState>().notNull().default("proposed"),
    summary: text("summary").notNull(),
    sentVia: text("sent_via"),
    attemptsLeft: integer("attempts_left"),
    codeExpiresAt: timestamp("code_expires_at"),
    commandId: text("command_id"),
    endReason: text("end_reason"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    startedAt: timestamp("started_at"),
    endsAt: timestamp("ends_at"),
    endedAt: timestamp("ended_at"),
  },
  (t) => [
    index("doctor_session_org_idx").on(t.organizationId, t.createdAt),
    uniqueIndex("doctor_session_active_agent")
      .on(t.vmId)
      .where(sql`${t.state} in ('proposed', 'running')`),
  ],
);
