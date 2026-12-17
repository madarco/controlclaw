import { pgTable, text, timestamp, integer } from "drizzle-orm/pg-core";

/** A lease survives Inngest sleeps, which do not consume concurrency slots. */
export const baseImageLease = pgTable("base_image_lease", {
  id: text().primaryKey(),
  owner: text().notNull(),
  expiresAt: timestamp().notNull(),
  commit: text(),
  serverId: integer(),
});
