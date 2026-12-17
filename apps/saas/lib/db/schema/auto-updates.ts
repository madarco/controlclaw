import {
  pgTable,
  text,
  timestamp,
  boolean,
  integer,
} from "drizzle-orm/pg-core";
import { organization } from "./auth";
export const orgUpdateSettings = pgTable("org_update_settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  autoUpdate: boolean("auto_update").notNull().default(false),
  autoUpdateConfirmedAt: timestamp("auto_update_confirmed_at"),
  /**
   * On by default. Set for an organization created from now on (`createDefaultUpdateSettings`),
   * never for an older one. The console asks the firewall by itself at the first heartbeat that can
   * work (`proposeDefaultAutoUpdate`). While nobody gets codes, a firewall with `update_tofu` turns
   * updates on at once (first use) and this stays set, so the Overview still adopts the owner's time
   * zone. Otherwise the firewall sends a code, and this is cleared once it has: one code, never a
   * second. Turning updates on or off by hand clears it too.
   */
  autoUpdateDefault: boolean("auto_update_default").notNull().default(false),
  windowStartHour: integer("window_start_hour").notNull().default(3),
  windowHours: integer("window_hours").notNull().default(3),
  timezone: text("timezone").notNull().default("UTC"),
  lastAutoRunAt: timestamp("last_auto_run_at"),
  lastAutoBatchId: text("last_auto_batch_id"),
});
