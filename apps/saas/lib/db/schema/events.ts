import { sql } from "drizzle-orm";
import { pgTable, text, timestamp, jsonb, index } from "drizzle-orm/pg-core";

export const event = pgTable(
  "event",
  {
    id: text().primaryKey(),
    type: text().notNull(),
    organizationId: text(),
    actorUserId: text(),
    payload: jsonb().notNull().default({}),
    createdAt: timestamp().notNull().defaultNow(),
  },
  (t) => [
    index("event_organization_id_idx").on(t.organizationId),
    index("event_type_idx").on(t.type),
    index("event_created_at_idx").on(t.createdAt),
    // How often an agent name was created lately (the certificate limit is per name): the admin
    // panel and the Create several check both ask by name, and the payload has no other index.
    index("event_vm_create_name_idx")
      .on(sql`(${t.payload}->>'name')`, t.createdAt)
      .where(sql`${t.type} = 'vm.create'`),
  ]
);

export type Event = typeof event.$inferSelect;
