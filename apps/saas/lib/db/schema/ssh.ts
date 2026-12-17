import { pgTable, text, timestamp, boolean, integer, index } from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { vm } from "./vm";

/**
 * Letting ControlClaw support into a box for a bounded window
 * (`apps/saas/docs/features/shell-access.md`).
 *
 * Boxes ship with no operator key and port 22 shut, and that is the promise in
 * `docs/security-design.md`. This table is what turns "we could get in if we had to" into "you
 * said yes, it is written down, and it ends by itself": one row per grant, carrying both halves of
 * the story — the consent round trip (a code the firewall sent over the organisation's own
 * channel, exactly as a firewall update does) and the session that consent bought.
 *
 * Two things about it are load-bearing:
 *
 *   - `privateKey` is the ONLY place a rescue key exists off the box, and it is sealed with
 *     `SECRETS_ENCRYPTION_KEY` (`lib/secrets-crypto.ts`) like every other secret the control plane
 *     has to hold. It is written here and nowhere else: not in `firewall_command.result`, not in
 *     an event, not in a log. It is deleted when the window ends.
 *   - `endsAt` is a record, not the enforcement. The box arms its own systemd timer at open time,
 *     so a control plane that forgets to close a grant — or one that has been taken over — cannot
 *     hold the door open.
 */

export type SshGrantStatus =
  /** Handed to the firewall; it has not answered yet. */
  | "queued"
  /** The firewall sent a code over an approved channel and is waiting for it. */
  | "awaiting_code"
  /** The box minted a key, installed it and opened the port. */
  | "open"
  /** Somebody closed it early. */
  | "closed"
  /** Its window ran out. */
  | "expired"
  | "failed"
  | "cancelled";

/** The statuses in which a grant is still going somewhere. */
export const SSH_OPEN_STATUSES: SshGrantStatus[] = ["queued", "awaiting_code", "open"];

export const sshGrant = pgTable(
  "ssh_grant",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The box being opened: an agent, or the organisation's own firewall. */
    vmId: text("vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    /** The firewall's own one-line summary — also what the code message said. */
    summary: text("summary").notNull(),
    status: text("status").$type<SshGrantStatus>().notNull().default("queued"),
    /** Why the customer is letting us in. Their words, shown to the operator and in the email. */
    note: text("note"),
    /** What was asked for. The real deadline is `endsAt`, stamped when the box answered. */
    windowHours: integer("window_hours").notNull(),

    // ---- the consent round trip ----
    /** Where the code went, e.g. "telegram:Marco". Never a shortcut: this is always set. */
    sentVia: text("sent_via"),
    attemptsLeft: integer("attempts_left"),
    /** When the CODE expires, not the grant. */
    codeExpiresAt: timestamp("code_expires_at"),
    commandId: text("command_id"),
    error: text("error"),
    requestedByUserId: text("requested_by_user_id"),

    // ---- the session ----
    /** The account a session logs in as; `ccsupport` on every box we build. */
    sshUser: text("ssh_user"),
    /** Where to point ssh: the box's own public address, not its proxied hostname. */
    host: text("host"),
    /**
     * Whether a shell as that user can become root. True on both kinds of box since T-70, and only
     * while the window is open: the box writes a sudoers drop-in at open and removes it at close,
     * at expiry, on a revoke and at boot. Recorded per grant rather than assumed, because grants
     * from before T-70 were genuinely not root and their rows must keep saying so.
     */
    sudo: boolean("sudo").notNull().default(false),
    /** `SHA256:…` of the key the box minted. What a login record is matched against. */
    fingerprint: text("fingerprint"),
    openedAt: timestamp("opened_at"),
    endsAt: timestamp("ends_at"),
    closedAt: timestamp("closed_at"),

    /** The private half, sealed with `SECRETS_ENCRYPTION_KEY`. Null once the window has ended. */
    privateKey: text("private_key"),
    privateKeyDeletedAt: timestamp("private_key_deleted_at"),

    // ---- who looked ----
    /** How many times an operator has asked for the key. Shown to the customer, not only to us. */
    readCount: integer("read_count").notNull().default(0),
    lastReadAt: timestamp("last_read_at"),
    lastReadByUserId: text("last_read_by_user_id"),

    /**
     * The Hetzner firewall opened for this window, so it can be taken away again. Its own
     * firewall rather than a rule on the box's existing one: an agent box shares nothing with the
     * default firewall every box carries, and adding 22 there would open it on every box in the
     * project.
     */
    hetznerFirewallId: integer("hetzner_firewall_id"),

    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    index("ssh_grant_vm_status_idx").on(t.vmId, t.status),
    index("ssh_grant_org_status_idx").on(t.organizationId, t.status),
    /** The expiry sweep and the operator page both read "open, oldest deadline first". */
    index("ssh_grant_status_ends_idx").on(t.status, t.endsAt),
  ],
);
