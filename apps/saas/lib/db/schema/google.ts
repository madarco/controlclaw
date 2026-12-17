import { pgTable, text, integer, boolean, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { vm } from "./vm";

/**
 * The organization's own Google account (docs/plans/google-account.md §7): one Google identity per
 * organization, held by the firewall, spent by `gog` on the agents that were given it.
 *
 * Like the integrations and Drive tables, **the control plane holds no credential and no hint of
 * one**. The OAuth client secret passes through once, encrypted inside the firewall command that
 * carries it (`firewall_command.payload_ciphertext`, wiped when the firewall picks it up), and then
 * lives only in the firewall's own encrypted store. The refresh token is never here at all: it is
 * minted on the firewall from a `code` this side only relays. The access token the agents' `gog`
 * actually spends is never here either — the firewall mints it and the proxy swaps it in.
 *
 * What is kept here is what the console shows: which account is connected, what it covers, which
 * agents may use it, what each box last reported, and the history of confirmed changes.
 */

/** Which Google services an organization granted. Mirrors `GoogleService` on the firewall. */
export type GoogleServiceName = "gmail" | "calendar" | "drive" | "contacts" | "sheets" | "docs";

/** How much of Gmail the agents get. `read-send` is the default: triage and reply, never delete. */
export type GmailScopeChoice = "full" | "readonly" | "send" | "read-send";
/** How much of Drive the agents get. Sheets and Docs follow this choice. */
export type DriveScopeChoice = "full" | "readonly" | "file";

/**
 * How the customer published their OAuth app. Stored because it decides whether the console warns
 * about the seven-day expiry, and because `invalid_grant` on an app still in Testing means something
 * different from `invalid_grant` on a published one (plan §3.3).
 */
export type GoogleAudience = "internal" | "external_production" | "external_testing";

/**
 * `pending` = the firewall has been asked but nothing is confirmed yet; `active` = the firewall holds
 * a working token; `failed` = Google refused it for good and a new connection is the only way back.
 */
export type GoogleAccountState = "pending" | "active" | "failed" | "removed";

export const googleAccount = pgTable(
  "google_account",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /**
     * The Google address, as the firewall read it back off the `id_token` the token endpoint
     * returned. Never typed by the person, so two connections are never a guess.
     */
    accountLabel: text("account_label"),
    /** What the agents were granted. */
    services: text("services").array().$type<GoogleServiceName[]>().notNull().default([]),
    /** What consent actually granted, which can be less than what was asked for. */
    scopes: text("scopes").array().$type<string[]>().notNull().default([]),
    gmailScope: text("gmail_scope").$type<GmailScopeChoice>().notNull().default("read-send"),
    driveScope: text("drive_scope").$type<DriveScopeChoice>().notNull().default("readonly"),
    audience: text("audience").$type<GoogleAudience>().notNull().default("external_testing"),
    /** Not a secret: it is public in every authorization URL. Shown so the client can be found again. */
    clientId: text("client_id"),
    /**
     * The Google Cloud project to bill API usage to (`GOG_QUOTA_PROJECT` → `X-Goog-User-Project`).
     * Nullable: with a user OAuth token Google already attributes quota to the client's own project,
     * and a project the identity may not use turns working calls into `USER_PROJECT_DENIED`.
     */
    projectId: text("project_id"),
    state: text("state").$type<GoogleAccountState>().notNull().default("pending"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  // One account per organization (plan §14.7 chose one for v1). A unique index rather than a check,
  // so a second connect replaces the row instead of quietly creating a second identity.
  (t) => [uniqueIndex("google_account_org").on(t.organizationId)],
);

/**
 * Which agents may use the account. A row here is the grant; without one an agent gets no
 * placeholder from the firewall and nothing it sends is ever swapped.
 */
export const googleAssignment = pgTable(
  "google_assignment",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    accountId: text("account_id")
      .notNull()
      .references(() => googleAccount.id, { onDelete: "cascade" }),
    vmId: text("vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("google_assignment_account_vm").on(t.accountId, t.vmId),
    index("google_assignment_org_idx").on(t.organizationId),
    index("google_assignment_vm_idx").on(t.vmId),
  ],
);

/**
 * What each agent box last reported from `GET /google/status`. A cache of what the box said, not a
 * source of truth: the box is, and this row is what the console draws when it has not asked it in
 * the last few seconds.
 */
export const googleAgentState = pgTable(
  "google_agent_state",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    vmId: text("vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    /** `gog --version` as the box read it. Null on a box that does not have `gog` yet. */
    gogVersion: text("gog_version"),
    /** Whether the box holds a placeholder. Never the placeholder itself. */
    hasPlaceholder: boolean("has_placeholder").notNull().default(false),
    lastError: text("last_error"),
    reportedAt: timestamp("reported_at").defaultNow().notNull(),
  },
  (t) => [uniqueIndex("google_agent_state_vm").on(t.vmId), index("google_agent_state_org_idx").on(t.organizationId)],
);

export type GoogleChangeKind = "connect" | "reconnect" | "forget" | "grant" | "revoke" | "set_services";
/**
 * `queued` = waiting for the firewall; `awaiting_authorization` = the firewall answered with a URL
 * and the person is at Google; `awaiting_code` = they came back and the firewall sent a
 * confirmation code.
 */
export type GoogleChangeStatus = "queued" | "awaiting_authorization" | "awaiting_code" | "applied" | "failed" | "expired" | "cancelled";

export const googleChange = pgTable(
  "google_change",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    accountId: text("account_id").references(() => googleAccount.id, { onDelete: "set null" }),
    /** Set for agent-level changes (grant, revoke). */
    vmId: text("vm_id").references(() => vm.id, { onDelete: "set null" }),
    kind: text("kind").$type<GoogleChangeKind>().notNull(),
    /**
     * What this change is asking for, held here rather than written onto the account at propose
     * time: a refused reconnect must not leave the console believing the grant changed.
     */
    services: text("services").array().$type<GoogleServiceName[]>(),
    gmailScope: text("gmail_scope").$type<GmailScopeChoice>(),
    driveScope: text("drive_scope").$type<DriveScopeChoice>(),
    audience: text("audience").$type<GoogleAudience>(),
    clientId: text("client_id"),
    projectId: text("project_id"),
    /**
     * Where the person has to go to consent, as the firewall built it. Held so the console can show
     * the link again after a reload — the firewall answers with it once, on the propose.
     */
    authorizeUrl: text("authorize_url"),
    /**
     * The `state` in that URL, which is what routes Google's callback back to this row. Generated on
     * the FIREWALL (it holds the PKCE verifier that goes with it) and read out of the authorization
     * URL when the propose settles, so this side never invents one.
     */
    oauthState: text("oauth_state"),
    /** The firewall's own one-line summary — the same words the confirmation message carries. */
    summary: text("summary").notNull(),
    status: text("status").$type<GoogleChangeStatus>().notNull().default("queued"),
    tofu: boolean("tofu").notNull().default(false),
    sentVia: text("sent_via"),
    attemptsLeft: integer("attempts_left"),
    /** When the confirmation code (or the authorization) runs out, as the firewall reported it. */
    expiresAt: timestamp("expires_at"),
    error: text("error"),
    /** The firewall command carrying this proposal, for telling a stale one from a slow one. */
    commandId: text("command_id"),
    requestedByUserId: text("requested_by_user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("google_change_org_idx").on(t.organizationId, t.createdAt), uniqueIndex("google_change_oauth_state").on(t.oauthState)],
);
