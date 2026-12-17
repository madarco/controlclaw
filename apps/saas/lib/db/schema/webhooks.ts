import { sql } from "drizzle-orm";
import { pgTable, text, integer, boolean, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { vm } from "./vm";

/**
 * Inbound webhook registrations (docs/plans/webhooks.md §5.1, §5.2).
 *
 * **The control plane's copy is a display copy.** The firewall holds the authoritative half in its
 * own sealed store: the target, the checks, and the HMAC secret. That split is not tidiness, it is
 * the feature's whole security claim. A consent code is a firewall primitive, so anything that
 * could reach this table without one would be a change nobody was asked to confirm. What lives
 * here is what the console draws, and what the sync is allowed to carry: the set of live ids,
 * whether each is enabled, its name and its limits.
 *
 * The HMAC secret is never here, not even hashed. It passes through once inside
 * `firewall_command.payload_ciphertext`, which is wiped when the firewall picks the command up.
 */

/** What kind of change a row in `webhook_change` is asking for. Mirrors the firewall's family. */
export type WebhookChangeKind = "register" | "retarget" | "reverify" | "forget";

/**
 * `queued` = handed to the firewall; `code_sent` = waiting for the person; `applied` = the firewall
 * confirmed it; `failed`/`expired`/`cancelled` = it did not happen and the display copy is unchanged.
 */
export type WebhookChangeStatus = "queued" | "code_sent" | "applied" | "failed" | "expired" | "cancelled";

/** How a delivery is checked. The material behind it lives only on the firewall. */
export type WebhookCheckKind = "hmac" | "oidc";

/** What the firewall last said about a registration: whether it can actually serve it (§5.2b). */
export type WebhookReadiness = "ready" | "needs_setup" | "unknown";

export const webhookRegistration = pgTable(
  "webhook_registration",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Display only. The person's own words for what this webhook is. */
    name: text("name").notNull(),
    /**
     * The agent a delivery is forwarded to. A DISPLAY copy: the firewall has its own and will not
     * take this one off a sync, so changing this row does not move where deliveries go.
     */
    targetVmId: text("target_vm_id").references(() => vm.id, { onDelete: "cascade" }),
    targetPort: integer("target_port").notNull(),
    targetPath: text("target_path").notNull().default("/"),
    /**
     * Which checks are on it, kinds only. Never the secret, never a hash of it, never the JWT
     * audience's signing material. Enough for the console to say "HMAC" or "Google OIDC".
     */
    checks: text("checks").array().$type<WebhookCheckKind[]>().notNull().default([]),
    maxBodyBytes: integer("max_body_bytes").notNull(),
    perMinute: integer("per_minute").notNull(),
    /** The sync carries this, so disabling one needs no code and no channel (§5.3). */
    enabled: boolean("enabled").notNull().default(true),
    /**
     * What the firewall last reported about this registration on its beat. `needs_setup` is a
     * rebuilt firewall that no longer holds the secret: deliveries answer 503 and the console has
     * to say so rather than showing it as healthy.
     */
    readiness: text("readiness").$type<WebhookReadiness>().notNull().default("unknown"),
    revokedAt: timestamp("revoked_at"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    index("webhook_registration_org_idx").on(t.organizationId),
    index("webhook_registration_vm_idx").on(t.targetVmId),
  ],
);

/**
 * One proposed change, waiting on the firewall and then on a person.
 *
 * Held apart from the registration for the reason `google_change` is: a change that is refused, or
 * that nobody confirms, must leave the console's copy exactly as it was. Nothing here is written
 * onto `webhook_registration` until the firewall reports the change applied.
 */
export const webhookChange = pgTable(
  "webhook_change",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    registrationId: text("registration_id").references(() => webhookRegistration.id, { onDelete: "cascade" }),
    kind: text("kind").$type<WebhookChangeKind>().notNull(),
    /** The firewall's own one-line summary: the same words the confirmation message carries. */
    summary: text("summary").notNull(),
    status: text("status").$type<WebhookChangeStatus>().notNull().default("queued"),
    /**
     * True when the firewall applied this without a code because nobody is approved on any channel
     * yet (§5.3). Recorded so the console can say so, rather than implying somebody confirmed it.
     */
    tofu: boolean("tofu").notNull().default(false),
    sentVia: text("sent_via"),
    attemptsLeft: integer("attempts_left"),
    expiresAt: timestamp("expires_at"),
    error: text("error"),
    commandId: text("command_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    index("webhook_change_org_idx").on(t.organizationId),
    index("webhook_change_registration_idx").on(t.registrationId),
    // One open change per organization, the same rule the firewall enforces for its consent codes:
    // a second proposal would overwrite the first one's pending code and leave a person holding a
    // code for something that is no longer what is being asked.
    uniqueIndex("webhook_change_one_open_per_org")
      .on(t.organizationId)
      .where(sql`status in ('queued', 'code_sent')`),
  ],
);
