import { pgTable, pgEnum, text, integer, boolean, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { vm } from "./vm";

/**
 * The organization's web search key (docs/features/web-search.md): which paid search provider its
 * agents use, and the history of confirmed changes.
 *
 * Deliberately NOT a row in `llm_credential`. That table holds model providers: each row carries a
 * default flag, per-agent bindings with a main/fallback slot, a model ref and an OpenClaw auth
 * profile. A search key has none of those — it is one org-wide key that every agent uses through
 * one `tools.web.search.provider` setting — and putting it there would mean adding `tavily` and
 * `brave` to `llm_provider` and then excluding them again from every query that means "a provider
 * an agent can answer with" (`OWN_AGENT_PROVIDERS`, `promoteDefault`, `autoBindTargets`, the
 * re-bind sweep, the AI-review picker).
 *
 * The key itself is never stored here. It passes through once, encrypted inside the firewall
 * command that carries it (`firewall_command.payload_ciphertext`, wiped when the firewall picks it
 * up), and then lives only in the firewall's encrypted store. What is kept is what the console
 * shows: which provider is set up, a hint, and the placeholder the agent boxes hold (not a secret).
 */

export const webSearchProviderEnum = pgEnum("web_search_provider", ["tavily", "brave"]);
export type WebSearchProvider = (typeof webSearchProviderEnum.enumValues)[number];

/** `pending` = handed to the firewall, not applied anywhere yet; `active` = the firewall holds it. */
export type WebSearchCredentialState = "pending" | "active" | "failed" | "removed";

/**
 * One row per organization, whatever provider it is on: OpenClaw takes a single
 * `tools.web.search.provider`, so switching from Tavily to Brave replaces this row's provider
 * rather than adding a second one. The row survives a removal (state `removed`) so the console can
 * still show what happened.
 */
export const webSearchCredential = pgTable(
  "web_search_credential",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    provider: webSearchProviderEnum("provider").notNull(),
    // Last 4 characters of the key. Never more.
    hint: text("hint"),
    // What the agent boxes hold in place of the key (the proxy swaps it). Not a secret.
    placeholder: text("placeholder"),
    state: text("state").$type<WebSearchCredentialState>().notNull().default("pending"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [uniqueIndex("web_search_credential_org").on(t.organizationId)],
);

export type WebSearchChangeKind = "add" | "replace" | "remove";
/**
 * `queued` = waiting for the firewall; `awaiting_code` = the firewall sent a confirmation code;
 * the rest are final. There is no `awaiting_login`: nobody signs in to a search provider.
 */
export type WebSearchChangeStatus = "queued" | "awaiting_code" | "applied" | "failed" | "expired" | "cancelled";

export const webSearchChange = pgTable(
  "web_search_change",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    credentialId: text("credential_id").references(() => webSearchCredential.id, { onDelete: "set null" }),
    provider: webSearchProviderEnum("provider").notNull(),
    kind: text("kind").$type<WebSearchChangeKind>().notNull(),
    // The firewall's own one-line summary (also what the code message says).
    summary: text("summary").notNull(),
    status: text("status").$type<WebSearchChangeStatus>().notNull().default("queued"),
    tofu: boolean("tofu").notNull().default(false),
    sentVia: text("sent_via"),
    attemptsLeft: integer("attempts_left"),
    expiresAt: timestamp("expires_at"),
    commandId: text("command_id"),
    error: text("error"),
    requestedByUserId: text("requested_by_user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("web_search_change_org_status_idx").on(t.organizationId, t.status), index("web_search_change_org_idx").on(t.organizationId, t.createdAt)],
);

/**
 * What one agent box last reported for web search (a slice of `GET /search/status`), so the console
 * can say which boxes are actually on the provider rather than only that the firewall applied it.
 */
export const webSearchAgentState = pgTable(
  "web_search_agent_state",
  {
    vmId: text("vm_id")
      .primaryKey()
      .references(() => vm.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // The provider the box has in `tools.web.search.provider`, ours or not.
    provider: text("provider"),
    /** `active` = the box took our provider; `failed` = it refused (see `lastError`). */
    state: text("state").$type<"active" | "failed">().notNull().default("active"),
    lastError: text("last_error"),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("web_search_agent_state_org_idx").on(t.organizationId)],
);
