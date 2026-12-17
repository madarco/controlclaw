import { pgTable, text, timestamp, index } from "drizzle-orm/pg-core";

/**
 * One row per message sent from the public contact form (`app/(site)/contact`), kept for a day so
 * the form can limit how many messages one network sends. The IP is stored only as an HMAC with a
 * server secret, never in the clear, and the row holds nothing from the message itself.
 */
export const contactRateLimit = pgTable(
  "contact_rate_limit",
  {
    id: text("id").primaryKey(),
    ipHash: text("ip_hash").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("contact_rate_limit_ip_created_idx").on(t.ipHash, t.createdAt)],
);
