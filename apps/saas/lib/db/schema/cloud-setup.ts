import { pgTable, text, timestamp, integer } from "drizzle-orm/pg-core";

/**
 * What this console made at its cloud provider on first use (docs/plans/own-cloud-key.md §1.2).
 * One row, `id = "install"`.
 *
 * - `installId`: the value of the `cc-install` label on everything this console creates, so it can
 *   tell its own resources from anyone else's in the same project. Made once, never changed. A cloud
 *   deployment on Vercel uses a fixed value instead (`production`, `preview`) and has no row.
 * - The inert SSH key and the default firewall, made from the token alone when
 *   `HCLOUD_NO_ACCESS_SSH_KEY` / `HCLOUD_FIREWALL_ID` are not set. An env var always wins.
 */
export const cloudSetup = pgTable("cloud_setup", {
  id: text().primaryKey(),
  installId: text().notNull(),
  noAccessKeyName: text(),
  noAccessKeyId: integer(),
  defaultFirewallId: integer(),
  createdAt: timestamp().notNull().defaultNow(),
  updatedAt: timestamp().notNull().defaultNow(),
});
