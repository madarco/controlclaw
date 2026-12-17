import { pgTable, text, timestamp, boolean, uniqueIndex } from "drizzle-orm/pg-core";
import { organization, user } from "./auth";

/**
 * Remote access with Tailscale on a self-hosted console (apps/saas/docs/features/tailscale.md,
 * "Remote access to a console on one machine"). One row per organization; a self-hosted console has
 * one organization.
 *
 * - The credential is a Tailscale OAuth client (`oauth`: the console mints a single-use, tagged key
 *   for each machine) or a reusable auth key (`authkey`). It is kept encrypted
 *   (`lib/secrets-crypto.ts`) and never shown again, and never leaves the console: a box gets a key
 *   minted for it, through the existing join (firewall command, encrypted half).
 * - `tailnetName` is the console's MagicDNS name as its Tailscale container reported it
 *   (`controlclaw.tail1234.ts.net`). The console's browser address is `https://<tailnetName>`.
 */
export type ConsoleTailnetCredential = "oauth" | "authkey";
/** `starting`: the container was made and has not reported a name yet. */
export type ConsoleTailnetState = "starting" | "on" | "failed";

export const consoleTailnet = pgTable(
  "console_tailnet",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    credential: text("credential").$type<ConsoleTailnetCredential>().notNull(),
    /** The OAuth client's id (the secret alone cannot get a token). Null for an auth key. */
    clientId: text("client_id"),
    secretCiphertext: text("secret_ciphertext").notNull(),
    secretIv: text("secret_iv").notNull(),
    secretAuthTag: text("secret_auth_tag").notNull(),
    /** The console's node name on the tailnet, as the owner chose it (`controlclaw`). */
    nodeName: text("node_name").notNull(),
    /** New agents join at create. */
    agentsJoin: boolean("agents_join").notNull().default(true),
    state: text("state").$type<ConsoleTailnetState>().notNull().default("starting"),
    tailnetName: text("tailnet_name"),
    /** The OAuth client has Devices Core: the console removes the machines it made. Read at Connect. */
    devicesScope: boolean("devices_scope"),
    /** The tailnet has HTTPS certificates on (`CertDomains` in the node's status). */
    httpsOn: boolean("https_on"),
    lastError: text("last_error"),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [uniqueIndex("console_tailnet_org").on(t.organizationId)],
);

export type ConsoleTailnetRow = typeof consoleTailnet.$inferSelect;
