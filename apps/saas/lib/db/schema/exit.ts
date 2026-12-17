import { bigint, index, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { organization } from "./auth";

/**
 * The prepaid balance behind **ControlClaw residential (included)**
 * (docs/features/residential-exit.md): the residential exit a customer gets without a proxy
 * account of their own.
 *
 * Every plan includes a small monthly allowance of residential bytes. Past that, bytes come out of
 * credit packs bought up front. Nothing is ever billed after the fact, so when both are gone the
 * relay refuses new connections and cuts the ones it has.
 *
 * The relay token is not here. Like the included AI key, it passes through once inside an
 * encrypted firewall command and then lives only in the firewall's store; what stays is its id
 * (so a rotated one can be refused) and a six-character hint.
 */

/** `off` = never minted; `starting` = the token is on its way to the firewall. */
export type ExitTokenState = "off" | "starting" | "active" | "failed" | "removed";

export const exitAllowance = pgTable("exit_allowance", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  /** The plan's monthly allowance, in bytes, as it stood when the period opened. */
  includedBytes: bigint("included_bytes", { mode: "number" }).notNull().default(0),
  /** Total metered this period, including bytes that came out of credit. */
  usedBytes: bigint("used_bytes", { mode: "number" }).notNull().default(0),
  /** Prepaid credit left, in bytes. Bought in packs; does NOT reset with the month. */
  purchasedBytes: bigint("purchased_bytes", { mode: "number" }).notNull().default(0),
  /** Start of the current calendar month, UTC. Rolling it over clears `usedBytes`. */
  periodStart: timestamp("period_start").notNull().defaultNow(),

  /** The token the firewall is believed to hold. Only ever the one it accepted. */
  tokenId: text("token_id"),
  tokenHint: text("token_hint"),
  tokenState: text("token_state").$type<ExitTokenState>().notNull().default("off"),
  /**
   * A token that has been handed to the firewall but not confirmed yet. It only becomes `tokenId`
   * when the firewall says it took it: an exit change can sit on a confirmation code for ten
   * minutes, and revoking the working token at that point would kill a live exit for a change
   * that may never be confirmed.
   */
  pendingTokenId: text("pending_token_id"),
  pendingTokenHint: text("pending_token_hint"),
  /**
   * The `residential_exit_change` that minted `pendingTokenId`.
   *
   * Without it every `exit.*` result settled the allowance, whatever change it belonged to and
   * whatever it said. A wrong code (`invalid_code`) retired the pending token while the change
   * was still waiting for the right one, so the right one then found nothing to promote; and a
   * `cancelled` result, being `ok`, promoted a token the firewall had just thrown away.
   */
  pendingChangeId: text("pending_change_id"),
  /** The token the relay must refuse: the one a confirmed rotation replaced. */
  revokedTokenId: text("revoked_token_id"),
  lastError: text("last_error"),
  /** Last usage batch applied, so the console can say how fresh the bar is. */
  lastReportAt: timestamp("last_report_at"),
  /** Highest usage alert sent this period (0, 80 or 100). */
  alertedPercent: bigint("alerted_percent", { mode: "number" }).notNull().default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

/**
 * One row per usage batch the relay has had accepted. The primary key is the relay's own
 * idempotency key, so a batch whose reply was lost is retried and applied once.
 *
 * This is the whole per-organization record the relay's metering leaves behind: an org id, a byte
 * count and an hour. No host, no port, no path — the relay never has them to send. Rows are
 * pruned after `EXIT_USAGE_RETENTION_DAYS` (see exit-allowance.server.ts).
 */
export const exitUsageReport = pgTable(
  "exit_usage_report",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    relay: text("relay").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    /** The hour the bytes fall in, UTC, so the ledger can be read without per-connection rows. */
    hour: timestamp("hour").notNull(),
    receivedAt: timestamp("received_at").defaultNow().notNull(),
  },
  (t) => [index("exit_usage_report_org_idx").on(t.organizationId, t.hour)],
);

export type ExitCreditPurchaseState = "pending" | "paid" | "failed";

/** A credit pack bought in Stripe. One row per checkout session, which is what makes it idempotent. */
export const exitCreditPurchase = pgTable(
  "exit_credit_purchase",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    stripeSessionId: text("stripe_session_id").notNull().unique(),
    gigabytes: bigint("gigabytes", { mode: "number" }).notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
    currency: text("currency").notNull().default("usd"),
    state: text("state").$type<ExitCreditPurchaseState>().notNull().default("pending"),
    requestedByUserId: text("requested_by_user_id"),
    creditedAt: timestamp("credited_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("exit_credit_purchase_org_idx").on(t.organizationId, t.createdAt)],
);

export const exitAllowanceRelations = relations(exitAllowance, ({ one }) => ({
  organization: one(organization, {
    fields: [exitAllowance.organizationId],
    references: [organization.id],
  }),
}));
