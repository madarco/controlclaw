import { MemberRole } from "@/lib/permissions";
import { relations } from "drizzle-orm";
import { pgTable, text, timestamp, boolean, integer, jsonb, index } from "drizzle-orm/pg-core";

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").default(false).notNull(),
  image: text("image"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
  role: text("role"),
  banned: boolean("banned").default(false),
  banReason: text("ban_reason"),
  banExpires: timestamp("ban_expires"),
  /** Free-form per-user settings (see `lib/user-preferences.ts`); Better Auth ignores it. */
  preferences: jsonb("preferences"),
  /**
   * Set by the `twoFactor` plugin once an authenticator app has been verified, and cleared when
   * two-factor is turned off or reset. It is the flag every sign-in path checks, so it is the one
   * that decides whether a second factor is demanded — the `two_factor` row alone is not enough.
   */
  twoFactorEnabled: boolean("two_factor_enabled").default(false),
});

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at").notNull(),
  token: text("token").notNull().unique(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  activeOrganizationId: text("active_organization_id"),
  activeTeamId: text("active_team_id").notNull(),
  impersonatedBy: text("impersonated_by"),
}, (t) => [
  index("session_user_id_idx").on(t.userId),
]);

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at"),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
}, (t) => [
  index("account_user_id_idx").on(t.userId),
]);

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
});

export const organization = pgTable("organization", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  logo: text("logo"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  metadata: text("metadata"),
  // MADA: for payments:
  stripeCustomerId: text("stripe_customer_id"),
  /**
   * Owners-only switch: everyone in this organization must have two-factor on. Members who do not
   * are sent to `/settings/security` before they can use the console (see `ConsoleLayout`).
   * Not a Better Auth field — ours, read by our own gate.
   */
  requireTwoFactor: boolean("require_two_factor").default(false).notNull(),
  /**
   * Owners' and admins' switch on Devices → Apps: confirmation codes for changes an app
   * asks for over MCP are typed in the console only, never into the app. Off by default, which
   * matches WebMCP (docs/plans/controlplane-mcp.md D4). Not a Better Auth field.
   */
  mcpCodesInConsole: boolean("mcp_codes_in_console").default(false).notNull(),
  /**
   * ControlClaw tools for agents (docs/plans/controlplane-mcp.md §9, D9): `off`, `read`, or
   * `read_and_request`. The column's default is `off`, which is what every organization that existed
   * before this has; an organization created from now on starts at `read_and_request` through
   * `$defaultFn`, which Drizzle fills in on insert (better-auth inserts through Drizzle too).
   */
  agentMcp: text("agent_mcp")
    .$type<"off" | "read" | "read_and_request">()
    .default("off")
    .$defaultFn(() => "read_and_request")
    .notNull(),
});

export const member = pgTable("member", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  role: text("role").default("member").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  index("member_organization_id_idx").on(t.organizationId),
  index("member_user_id_idx").on(t.userId),
]);

export type Member = typeof member.$inferSelect;

export const invitation = pgTable("invitation", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: text("role"),
  teamId: text("team_id"),
  status: text("status").default("pending").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  inviterId: text("inviter_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  index("invitation_organization_id_idx").on(t.organizationId),
]);

export const team = pgTable("team", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  /** Better Auth 1.7 keeps its own count of the team's members here. */
  memberCount: integer("member_count").default(0).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date()),
}, (t) => [
  index("team_organization_id_idx").on(t.organizationId),
]);

export const teamMember = pgTable("team_member", {
  id: text("id").primaryKey(),
  teamId: text("team_id")
    .notNull()
    .references(() => team.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  /**
   * Better Auth 1.7 hashes (teamId, userId) into this to make "already a member" a unique-index
   * question instead of a read. Nullable on purpose: rows written before 1.7 have none, and the
   * library falls back to the (teamId, userId) pair when it is missing.
   */
  membershipKey: text("membership_key").unique(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  index("team_member_team_id_idx").on(t.teamId),
  index("team_member_user_id_idx").on(t.userId),
]);

export const apikey = pgTable("apikey", {
  id: text("id").primaryKey(),
  name: text("name"),
  start: text("start"),
  prefix: text("prefix"),
  key: text("key").notNull(),
  /**
   * Who owns the key. The plugin's field is `referenceId`; with the default `references` setting
   * it holds a user id, which is exactly what this column has always held. So the property is
   * renamed to what the library looks for while the physical column stays `user_id` — renaming
   * the column as well would buy nothing and put a needless rewrite in a production migration.
   */
  referenceId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  /** Which of the plugin's key configurations this key belongs to. */
  configId: text("config_id").default("default").notNull(),
  refillInterval: integer("refill_interval"),
  refillAmount: integer("refill_amount"),
  lastRefillAt: timestamp("last_refill_at"),
  enabled: boolean("enabled").default(true),
  rateLimitEnabled: boolean("rate_limit_enabled").default(true),
  rateLimitTimeWindow: integer("rate_limit_time_window").default(86400000),
  rateLimitMax: integer("rate_limit_max").default(10),
  requestCount: integer("request_count").default(0),
  remaining: integer("remaining"),
  lastRequest: timestamp("last_request"),
  expiresAt: timestamp("expires_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
  permissions: text("permissions"),
  metadata: text("metadata"),
}, (t) => [
  index("apikey_config_id_idx").on(t.configId),
  index("apikey_reference_id_idx").on(t.referenceId),
]);

/**
 * One row per user who has set up an authenticator app, written by Better Auth's `twoFactor`
 * plugin. The columns are the plugin's own (`better-auth/plugins/two-factor` schema at 1.7.6), not
 * the ones the published docs list: 1.7 added `verified`, `failedVerificationCount` and
 * `lockedUntil`, and a schema that predates them silently breaks enrolment and the lockout. Our
 * schema is hand-written rather than generated, so these have to be kept in step with the plugin by
 * hand — that is what bit T-84.
 *
 * `secret` and `backupCodes` are the plugin's encrypted payloads; both are `returned: false`, so
 * they never leave the server. Never select them into anything a route hands back.
 *
 * The row survives `twoFactorEnabled` going false (Better Auth deletes it on `disable`), so the
 * flag on `user` is what sign-in reads, not the presence of this row.
 */
export const twoFactor = pgTable("two_factor", {
  id: text("id").primaryKey(),
  secret: text("secret").notNull(),
  backupCodes: text("backup_codes").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  /** False while enrolment is half-finished: a secret exists but no code has been verified yet. */
  verified: boolean("verified").default(true),
  /** Consecutive failed verifications, across challenges and factors. Reset on success. */
  failedVerificationCount: integer("failed_verification_count").default(0),
  /** Set once the failure budget is spent; the plugin refuses verification until it passes. */
  lockedUntil: timestamp("locked_until"),
}, (t) => [
  index("two_factor_secret_idx").on(t.secret),
  index("two_factor_user_id_idx").on(t.userId),
]);

/**
 * A WebAuthn credential, written by the `@better-auth/passkey` plugin. A passkey sign-in counts as
 * both factors at once — the authenticator only releases it after its own user check — so it is
 * deliberately exempt from the second-factor challenge in `lib/auth.ts`.
 *
 * `credentialID` keeps the plugin's spelling: Better Auth looks the field up by this exact name.
 * `aaguid` identifies the authenticator *model* (not the device or the user) and is what labels a
 * key as "1Password" or "iCloud Keychain"; privacy-preserving platforms send all zeroes, so it is
 * a hint and never something to key on.
 */
export const passkey = pgTable("passkey", {
  id: text("id").primaryKey(),
  /** What the user called it. Nullable: the plugin allows an unnamed key. */
  name: text("name"),
  publicKey: text("public_key").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  credentialID: text("credential_id").notNull(),
  /** The authenticator's signature counter; a decrease is how cloning would show up. */
  counter: integer("counter").notNull(),
  deviceType: text("device_type").notNull(),
  backedUp: boolean("backed_up").notNull(),
  transports: text("transports"),
  createdAt: timestamp("created_at").defaultNow(),
  aaguid: text("aaguid"),
}, (t) => [
  index("passkey_user_id_idx").on(t.userId),
  index("passkey_credential_id_idx").on(t.credentialID),
]);

export type TwoFactorRow = typeof twoFactor.$inferSelect;
export type PasskeyRow = typeof passkey.$inferSelect;

// Relations for Drizzle ORM queries

export const teamRelations = relations(team, ({ one, many }) => ({
  organization: one(organization, {
    fields: [team.organizationId],
    references: [organization.id],
  }),
  members: many(teamMember),
}));

export const teamMemberRelations = relations(teamMember, ({ one }) => ({
  team: one(team, {
    fields: [teamMember.teamId],
    references: [team.id],
  }),
  user: one(user, {
    fields: [teamMember.userId],
    references: [user.id],
  }),
}));

export const memberRelations = relations(member, ({ one }) => ({
  organization: one(organization, {
    fields: [member.organizationId],
    references: [organization.id],
  }),
  user: one(user, {
    fields: [member.userId],
    references: [user.id],
  }),
}));

export const userRelations = relations(user, ({ many }) => ({
  members: many(member),
  teamMembers: many(teamMember),
}));

export const organizationRelations = relations(organization, ({ many }) => ({
  members: many(member),
  teams: many(team),
}));
