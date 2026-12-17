import {
  pgTable,
  text,
  timestamp,
  jsonb,
  uniqueIndex,
  index,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { organization } from "./auth";
import { vm } from "./vm";
// Display metadata only. Keys and claim codes use firewall_command's encrypted, single-use secret.
export const agentmailOrg = pgTable("agentmail_org", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  agentmailOrgId: text("agentmail_org_id"),
  humanEmail: text("human_email"),
  authType: text("auth_type"),
  status: text("status").notNull(),
  limits: jsonb("limits").$type<Record<string, number>>().notNull().default({}),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
export const agentmailInbox = pgTable(
  "agentmail_inbox",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    address: text("address").notNull(),
    allowedSenders: jsonb("allowed_senders").$type<string[]>(),
    vmId: text("vm_id").references(() => vm.id, { onDelete: "set null" }),
    status: text("status").notNull(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("agentmail_inbox_org_address").on(t.organizationId, t.address),
    uniqueIndex("agentmail_inbox_vm").on(t.vmId),
    index("agentmail_inbox_org").on(t.organizationId),
  ],
);
export const agentmailChange = pgTable(
  "agentmail_change",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    action: text("action").notNull(),
    status: text("status").notNull().default("queued"),
    errorCode: text("error_code"),
    commandId: text("command_id"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("agentmail_change_one_open")
      .on(t.organizationId)
      .where(sql`${t.status} = 'queued'`),
  ],
);
