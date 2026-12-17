import {
  pgTable,
  pgEnum,
  text,
  integer,
  bigint,
  boolean,
  jsonb,
  timestamp,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";
import { organization } from "./auth";
import { vm } from "./vm";
import { llmCredential } from "./llm";

/**
 * Egress-filtering control plane (docs/mitm/plans/part4-controlplane-store-rules.md).
 *
 * - `mitmStore`  : the OPAQUE encrypted blob (credential values). ControlClaw holds
 *                  ciphertext only; the box decrypts. Operator-excluded. One per org.
 * - `egressRule` : PLAINTEXT allow/block/require_permission policy. Readable so the
 *                  dashboard can manage it; the box pulls it over an authed endpoint.
 */

/**
 * Where a rule's traffic leaves from (apps/saas/docs/features/residential-exit.md). `firewall` is
 * the org's own proxy box, which is where everything went before this existed. `residential` sends
 * it through the organisation's upstream residential proxy instead — and, because the site has to
 * see the agent browser's own TLS handshake, RELAYED rather than inspected. Only ever set on a
 * rule that already lets traffic out; the proxy refuses it on anything else.
 */
export const egressExitEnum = pgEnum("egress_exit", ["firewall", "residential"]);

export const egressEffectEnum = pgEnum("egress_effect", [
  "allow",
  "block",
  "require_permission",
  // "tunnel" = pass through UNINSPECTED (no TLS termination, credential swap, or body logging).
  // A deliberate, opt-in, dashboard-warned hole for non-HTTP / don't-inspect destinations.
  "tunnel",
]);

// Opaque two-payload store record (shape mirrors the firewall's record, rust/crates/cc-crypto/src/secret_store.rs).
export const mitmStore = pgTable("mitm_store", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  // { alg, version, salt, payload_box:{nonce,ct}, payload_user:{nonce,ct} } — ciphertext only.
  record: jsonb("record").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const egressRule = pgTable(
  "egress_rule",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // null = applies to all of the org's boxes
    vmId: text("vm_id").references(() => vm.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    matchDomain: text("match_domain").notNull(),
    matchPath: text("match_path"),
    matchMethod: text("match_method"),
    // Destination port — only used by `tunnel` rules for raw (non-TLS) TCP, where there's no SNI
    // so the proxy matches by IP + port. Null = any port (TLS tunnels match by SNI/match_domain).
    matchPort: integer("match_port"),
    effect: egressEffectEnum("effect").notNull().default("allow"),
    /** See `egressExitEnum`. Uninspected by construction, so it is refused on block/ask rules. */
    exit: egressExitEnum("exit").notNull().default("firewall"),
    /**
     * Which country this rule's residential traffic should come out in, as an ISO 3166-1 alpha-2
     * code. Null means the organisation's default (`residential_exit.country`), which is itself
     * allowed to be null — "wherever the provider puts us".
     *
     * Only read on a residential rule. It is kept when the rule goes back to the firewall so that
     * flipping the exit off and on again does not silently lose the choice.
     */
    exitCountry: text("exit_country"),
    priority: integer("priority").notNull().default(1000),
    enabled: boolean("enabled").notNull().default(true),
    /**
     * Inline AI review (docs/features/ai-firewall-review.md). On an `allow` rule the firewall asks
     * its model before a matching request leaves (it may block or hold it); on a
     * `require_permission` rule with an `aiPolicy`, the model may approve on a person's behalf.
     * Never on block/tunnel.
     */
    aiReview: boolean("ai_review").notNull().default(false),
    /** Ask rules: in plain English, what the model may approve without a person. */
    aiPolicy: text("ai_policy"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("egress_rule_org_idx").on(t.organizationId, t.enabled, t.priority)],
);

export const mitmStoreRelations = relations(mitmStore, ({ one }) => ({
  organization: one(organization, {
    fields: [mitmStore.organizationId],
    references: [organization.id],
  }),
}));

export const egressRuleRelations = relations(egressRule, ({ one }) => ({
  organization: one(organization, {
    fields: [egressRule.organizationId],
    references: [organization.id],
  }),
}));

/**
 * The firewall's AI review (apps/saas/docs/features/ai-firewall-review.md), one row per org.
 * The model runs on the firewall with the org's own credential (`credentialId`, an
 * `llm_credential` the firewall holds); the control plane only stores these settings and never
 * calls the model.
 */
export const egressAiSettings = pgTable("egress_ai_settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  /** Null when the credential was removed; the review then stays off until one is picked. */
  credentialId: text("credential_id").references(() => llmCredential.id, { onDelete: "set null" }),
  /** Model id for that provider, e.g. `typesafe-ai/jev` on the AI Gateway. */
  model: text("model").notNull(),
  /** Model calls per day, all review kinds together; past it the review pauses until tomorrow. */
  dailyCallCap: integer("daily_call_cap").notNull().default(5000),
  /** How often the periodic scan runs, in hours. */
  scanIntervalHours: integer("scan_interval_hours").notNull().default(6),
  /** Most AI auto-approvals per agent per hour; past it, requests go to a person. */
  autoApprovePerHour: integer("auto_approve_per_hour").notNull().default(30),
  /**
   * The owner's own words for the AI, up to 2000 characters each, null for none. Request: the
   * per-request judge. Review: the every-minute review, the scan and the explanation. The firewall
   * puts them in the questions, never in what the model is shown about the traffic.
   */
  requestInstructions: text("request_instructions"),
  reviewInstructions: text("review_instructions"),
  /**
   * AI Log Review (docs/plans/ai-log-review-split.md): the review every minute and the scan, apart
   * from `enabled`, which is the per-request AI Firewall (and the Messages rules' AI).
   */
  logReviewEnabled: boolean("log_review_enabled").notNull().default(true),
  /** Who is emailed about findings: owners and admins, the people in `logReviewNotifyUserIds`, or nobody. */
  logReviewNotify: text("log_review_notify").$type<"admins" | "members" | "nobody">().notNull().default("admins"),
  logReviewNotifyUserIds: text("log_review_notify_user_ids").array().notNull().default(sql`'{}'::text[]`),
  /** The lowest severity that is emailed. */
  logReviewNotifyMinSeverity: text("log_review_notify_min_severity").$type<"low" | "medium" | "high">().notNull().default("medium"),
  /** The last findings email, for the throttle. */
  logReviewNotifiedAt: timestamp("log_review_notified_at"),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

/**
 * An AI Log Review finding a person marked as a false alarm (docs/features/ai-firewall-review.md):
 * this host and kind of problem are expected, on one agent (`vm_id`) or on every agent (null).
 * The newest `AI_FALSE_ALARMS_MAX` go to the firewall with the AI settings, where the review and
 * the scan pass them to the model as a hint. Never an exclusion: the model can still flag them.
 */
export const aiFalseAlarm = pgTable(
  "ai_false_alarm",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Lower case, as the finding named it. */
    host: text("host").notNull(),
    /** The finding's category (`AI_CATEGORIES` without `normal`). */
    category: text("category").notNull(),
    /** The agent it is for, or null for every agent. Removed with the agent. */
    vmId: text("vm_id").references(() => vm.id, { onDelete: "cascade" }),
    /** Who marked it. Kept when they leave the organization. */
    createdByUserId: text("created_by_user_id"),
    /** A short note from the person, shown in the list; never sent to the firewall. */
    note: text("note"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("ai_false_alarm_org_host_category_vm").on(t.organizationId, t.host, t.category, sql`coalesce(${t.vmId}, '')`),
    index("ai_false_alarm_org_created_idx").on(t.organizationId, t.createdAt),
  ],
);

export type AiFalseAlarm = typeof aiFalseAlarm.$inferSelect;

/** What the firewall says Team chat is doing (`team_chat.state` on its beat). */
export type TeamChatState = "off" | "starting" | "running" | "stopping" | "failed";
/** One agent's place in Team chat, as the firewall reports it. */
export type TeamChatAgentStatus = "connecting" | "connected" | "failed" | "removing";
export type TeamChatAgent = { vmId: string; status: TeamChatAgentStatus; error: string | null; at: string };
export type TeamChatPending = { changeId: string; expiresAt: string };

/**
 * Team chat (apps/saas/docs/features/team-chat.md): a ClickClack server on the org's firewall, one
 * row per org. `desired` is what an owner or admin asked for; `state`, `message`, `pending` and
 * `agents` are copied from the firewall's beat and are only metadata, never chat content.
 * `changeId` is the `agent_update_change` (purpose `team_chat`) waiting for a code, if any.
 */
export const teamChat = pgTable("team_chat", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  desired: boolean("desired").notNull().default(false),
  state: text("state").$type<TeamChatState>().notNull().default("off"),
  message: text("message"),
  pending: jsonb("pending").$type<TeamChatPending | null>(),
  agents: jsonb("agents").$type<TeamChatAgent[]>().notNull().default([]),
  changeId: text("change_id"),
  /** The firewall's beat says it ships `teamchat_stats` records (team-chat-overview-charts.md). */
  statsSupported: boolean("stats_supported").notNull().default(false),
  /** People in the workspace, from the newest `teamchat_stats` record; null before the first. */
  people: integer("people"),
  /** When the newest `teamchat_stats` record arrived. */
  statsAt: timestamp("stats_at"),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

/**
 * The organisation's residential exit (apps/saas/docs/features/residential-exit.md): one row per
 * org, and **no secret in it**. The provider password travels once inside an encrypted firewall
 * command and lives only in the firewall's own store; what is kept here is what the console shows
 * and what the firewall reports back about how the exit is doing.
 *
 * Same division as `llm_credential`: the control plane holds the shape of a credential, never its
 * value.
 */
export const residentialExit = pgTable("residential_exit", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  /** Preset id (`oxylabs`, `apify`, …) or `custom`. Display only; the firewall never reads it. */
  provider: text("provider").notNull(),
  scheme: text("scheme").notNull().default("http"),
  host: text("host").notNull(),
  port: integer("port").notNull(),
  /** Where each provider puts the sticky session; `{username}`/`{password}`/`{session}`, `[...]` optional. */
  usernameTemplate: text("username_template").notNull(),
  passwordTemplate: text("password_template").notNull(),
  /** What the console shows in place of the account name, e.g. `customer-acme…`. */
  usernameHint: text("username_hint"),
  /** One exit IP per agent box, derived on the firewall from a salt that never leaves it. */
  sticky: boolean("sticky").notNull().default(false),
  /**
   * The organisation's default exit country (ISO 3166-1 alpha-2, uppercase), or null for whatever
   * the provider gives. A rule may override it with `egress_rule.exit_country`. Changing it is a
   * consent-coded firewall change like the credential itself, because it changes where every
   * residential rule in the org comes out.
   */
  country: text("country"),
  /** pending | active | failed | removed — mirrors `llm_credential.state`. */
  state: text("state").notNull().default("pending"),
  lastError: text("last_error"),
  /** Monthly ceiling in bytes; null means none. On by default, because the bill is the customer's. */
  capBytes: bigint("cap_bytes", { mode: "number" }),
  // Everything below is REPORTED by the firewall on its heartbeat. The control plane displays it
  // and decides nothing from it.
  lastCheckAt: timestamp("last_check_at"),
  lastCheckOk: boolean("last_check_ok"),
  observedExitIp: text("observed_exit_ip"),
  /**
   * The country the echo service put that address in. It is what proves a chosen country actually
   * took: a provider with no addresses in a country may refuse the connection, or may quietly
   * hand over one from somewhere else, and only this tells the two apart.
   */
  observedExitCountry: text("observed_exit_country"),
  lastCheckError: text("last_check_error"),
  usageMonth: text("usage_month"),
  bytesIn: bigint("bytes_in", { mode: "number" }).notNull().default(0),
  bytesOut: bigint("bytes_out", { mode: "number" }).notNull().default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

/** One open change at a time, like `llm_change`: the firewall holds one pending code per org. */
export const residentialExitChange = pgTable(
  "residential_exit_change",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** add | replace | remove | settings */
    kind: text("kind").notNull(),
    /** The line the firewall put in the code message, mirrored here so the dialog can show it. */
    summary: text("summary").notNull(),
    /** queued | awaiting_code | applied | failed | cancelled | expired */
    status: text("status").notNull().default("queued"),
    /**
     * What the exit becomes IF this change applies: provider, host, port, templates, hint, sticky,
     * cap. It waits here rather than in `residential_exit`, because a change that is cancelled, or
     * whose code expires, must leave the live exit exactly as it was. Writing it optimistically
     * meant a first connect abandoned at the code prompt left the console showing a configured
     * exit whose credential the firewall had never been given, and a replace abandoned the same
     * way left the console describing an account the firewall was not using.
     *
     * Never a secret: the password goes in the command's encrypted half and nowhere else.
     */
    desired: jsonb("desired").$type<Record<string, unknown>>(),
    sentVia: text("sent_via"),
    attemptsLeft: integer("attempts_left"),
    expiresAt: timestamp("expires_at"),
    error: text("error"),
    requestedByUserId: text("requested_by_user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("residential_exit_change_org_idx").on(t.organizationId, t.createdAt)],
);

export const residentialExitRelations = relations(residentialExit, ({ one }) => ({
  organization: one(organization, {
    fields: [residentialExit.organizationId],
    references: [organization.id],
  }),
}));

export type ResidentialExit = typeof residentialExit.$inferSelect;
export type ResidentialExitChange = typeof residentialExitChange.$inferSelect;

export type MitmStore = typeof mitmStore.$inferSelect;
export type EgressAiSettings = typeof egressAiSettings.$inferSelect;
export type EgressRule = typeof egressRule.$inferSelect;

/** One thing a deleted firewall held that the organisation has to set up again (T-109). */
export type FirewallForgottenItem = {
  kind: "llm" | "search" | "channel" | "connector" | "google" | "drive" | "exit" | "webhook";
  /** The row it was, so the notice can tell when it has been set up again. */
  id: string;
  /** What it is called in the console: "OpenAI key", "Telegram bot @x", "Google account a@b.c". */
  name: string;
};

/**
 * What went with the organisation's firewall, told once on the console (T-109). A firewall holds
 * every secret the organisation gave it and nothing else has a copy, so deleting the last agent
 * without keeping the firewall takes them all. One row per organisation: a second teardown before
 * the first notice was read adds to it.
 */
export const firewallForgotten = pgTable("firewall_forgotten", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  items: jsonb("items").$type<FirewallForgottenItem[]>().notNull().default([]),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  dismissedAt: timestamp("dismissed_at"),
});

export type FirewallForgotten = typeof firewallForgotten.$inferSelect;
