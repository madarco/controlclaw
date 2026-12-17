import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  timestamp,
  jsonb,
  boolean,
  integer,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { vm } from "./vm";
import type { PhoneSummary } from "@/app/(phone)/lib/phone.schema";
import type { FirewallChangeStatus } from "@/app/(channels)/lib/firewall-change";
export const phoneAccount = pgTable(
  "phone_account",
  {
    organizationId: text("organization_id")
      .primaryKey()
      .references(() => organization.id, { onDelete: "cascade" }),
    accountKey: text("account_key"),
    // Masked display copy (AC…last4); accountKey alone reserves the account.
    accountSid: text("account_sid"),
    assignedVmId: text("assigned_vm_id").references(() => vm.id, {
      onDelete: "set null",
    }),
    snapshot: jsonb("snapshot").$type<PhoneSummary>(),
    needsToken: boolean("needs_token").notNull().default(false),
    seenAt: timestamp("seen_at"),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("phone_account_key_unique").on(t.accountKey),
    uniqueIndex("phone_account_agent_unique").on(t.assignedVmId),
  ],
);
export const phoneChange = pgTable(
  "phone_change",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    status: text("status")
      .$type<FirewallChangeStatus>()
      .notNull()
      .default("queued"),
    summary: text("summary").notNull(),
    tofu: boolean("tofu").notNull().default(false),
    sentVia: text("sent_via"),
    attemptsLeft: integer("attempts_left"),
    expiresAt: timestamp("expires_at"),
    error: text("error"),
    commandId: text("command_id"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("phone_change_one_open")
      .on(t.organizationId)
      .where(sql`${t.status} in ('queued', 'awaiting_code')`),
  ],
);
