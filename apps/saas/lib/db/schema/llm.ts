import { pgTable, pgEnum, text, integer, boolean, jsonb, timestamp, index, uniqueIndex, doublePrecision } from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import type { LlmProvider as SharedLlmProvider } from "@controlclaw/console-ui/lib/llm-states";
import { organization } from "./auth";
import { vm } from "./vm";

/**
 * Model providers (docs/features/llm-providers.md): the organization's LLM credentials and which
 * agent uses which.
 *
 * The control plane never stores a key or a token: it passes through once, encrypted inside the
 * firewall command that carries it (`firewall_command.payload_ciphertext`, wiped when the
 * firewall picks it up), and then lives only in the firewall's encrypted store. What is kept here
 * is what the console shows: which providers are set up, a hint, the placeholder the agent boxes
 * hold (not a secret), and the history of confirmed changes.
 */

/** `controlclaw_included` is the plan's included AI tokens: our gateway key for the org (see `orgAiQuota`). */
export const llmProviderEnum = pgEnum("llm_provider", ["openai", "openai_codex", "anthropic", "google", "openrouter", "vercel_gateway", "controlclaw_included"]);
export type LlmProvider = (typeof llmProviderEnum.enumValues)[number];
/** The shared views keep their own list (`LLM_PROVIDERS`); this stops compiling when the two differ. */
export const LLM_PROVIDERS_MATCH: [LlmProvider] extends [SharedLlmProvider] ? ([SharedLlmProvider] extends [LlmProvider] ? true : never) : never = true;

export type LlmCredentialKind = "api_key" | "token" | "oauth";
/** `pending` = handed to the firewall, not applied anywhere yet; `active` = the firewall holds it. */
export type LlmCredentialState = "pending" | "active" | "failed" | "removed";
/** `placeholder` = boxes hold a placeholder the proxy swaps; `plain` = the real key is on the boxes. */
export type LlmCredentialMode = "placeholder" | "plain";

export const llmCredential = pgTable(
  "llm_credential",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    provider: llmProviderEnum("provider").notNull(),
    kind: text("kind").$type<LlmCredentialKind>().notNull(),
    label: text("label"),
    // Last 4 characters of a key, or the account email of a login. Never more.
    hint: text("hint"),
    // What the agent boxes hold in place of the secret (the proxy swaps it). Not a secret.
    placeholder: text("placeholder"),
    state: text("state").$type<LlmCredentialState>().notNull().default("pending"),
    // New agents are bound to the default credential when they come up.
    isDefault: boolean("is_default").notNull().default(false),
    mode: text("mode").$type<LlmCredentialMode>().notNull().default("placeholder"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [uniqueIndex("llm_credential_org_provider").on(t.organizationId, t.provider)],
);

export type AgentLlmBindingState = "pending" | "active" | "failed" | "removed";
/** An agent answers with its `primary` and falls back to its `secondary`. One of each, at most. */
export type AgentLlmRole = "primary" | "secondary";

/** What the box last reported for this agent (a slice of `GET /llm/status`). */
export type AgentLlmBoxStatus = {
  primary: string | null;
  fallbacks: string[];
  providers: string[];
  /**
   * How the box searches its memory (`AgentMemorySearch`); null when the box could not say.
   * Spelled out rather than imported, because this file must stay free of app imports — keep it
   * in step with `AgentMemorySearch` in `app/(llm)/lib/llm.schema.ts`.
   */
  memory?: "semantic" | "semantic-key" | "semantic-own" | "keyword" | "keyword-own-key" | "keyword-can-enable" | "keyword-exhausted" | "starting" | null;
  at: string;
  /** Last read attempt, successful or not; spaces out the firewall beat's reads of a box that is down. */
  triedAt?: string;
};

export const agentLlmBinding = pgTable(
  "agent_llm_binding",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    vmId: text("vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    credentialId: text("credential_id")
      .notNull()
      .references(() => llmCredential.id, { onDelete: "cascade" }),
    // OpenClaw model ref, `provider/model`.
    model: text("model").notNull(),
    /**
     * Which slot this binding holds. Null only on a removed binding: the row stays so re-binding
     * the same credential reuses it, and null slots do not collide in the unique index below
     * (Postgres treats them as distinct), so history never takes a slot from a live binding.
     */
    role: text("role").$type<AgentLlmRole>(),
    state: text("state").$type<AgentLlmBindingState>().notNull().default("pending"),
    boxStatus: jsonb("box_status").$type<AgentLlmBoxStatus>(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    uniqueIndex("agent_llm_binding_vm_credential").on(t.vmId, t.credentialId),
    uniqueIndex("agent_llm_binding_vm_role").on(t.vmId, t.role),
    index("agent_llm_binding_org_idx").on(t.organizationId),
  ],
);

export type LlmChangeKind = "add" | "replace" | "remove" | "bind" | "unbind" | "set_model";
/**
 * `awaiting_login` = a ChatGPT device login is open (the person approves at OpenAI); `queued` =
 * waiting for the firewall; `awaiting_code` = the firewall sent a confirmation code; the rest
 * are final.
 */
export type LlmChangeStatus = "awaiting_login" | "queued" | "awaiting_code" | "applied" | "failed" | "expired" | "cancelled";

export const llmChange = pgTable(
  "llm_change",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // Set for agent-level changes (bind, unbind, set_model).
    vmId: text("vm_id").references(() => vm.id, { onDelete: "set null" }),
    credentialId: text("credential_id").references(() => llmCredential.id, { onDelete: "set null" }),
    provider: llmProviderEnum("provider").notNull(),
    kind: text("kind").$type<LlmChangeKind>().notNull(),
    // The firewall's own one-line summary (also what the code message says).
    summary: text("summary").notNull(),
    status: text("status").$type<LlmChangeStatus>().notNull().default("queued"),
    tofu: boolean("tofu").notNull().default(false),
    sentVia: text("sent_via"),
    attemptsLeft: integer("attempts_left"),
    expiresAt: timestamp("expires_at"),
    commandId: text("command_id"),
    // ChatGPT device login in flight: the device auth id, encrypted, wiped once exchanged.
    loginCiphertext: text("login_ciphertext"),
    loginUserCode: text("login_user_code"),
    loginVerifyUrl: text("login_verify_url"),
    loginIntervalMs: integer("login_interval_ms"),
    loginLastPollAt: timestamp("login_last_poll_at"),
    error: text("error"),
    requestedByUserId: text("requested_by_user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    index("llm_change_org_status_idx").on(t.organizationId, t.status),
    // An agent's own history, newest first: the re-bind sweep reads it on every firewall beat,
    // and `runListAgentLlm` on every Model page.
    index("llm_change_vm_idx").on(t.vmId, t.createdAt),
  ],
);

/**
 * `active` = the key works; `exhausted` = this month's budget is spent; `disabled` = no plan, so
 * no key; `failed` = the key could not be created (retried).
 */
export type OrgAiQuotaState = "active" | "exhausted" | "disabled" | "failed";

/**
 * Included AI tokens (docs/features/included-ai-tokens.md): one Vercel AI Gateway key per
 * organization, with a monthly budget. The key string is never stored here: it goes to the
 * firewall once, inside an encrypted `llm.propose`. What is kept is the gateway's id for the key
 * (not a secret) and the spend last read from the gateway.
 */
export const orgAiQuota = pgTable("org_ai_quota", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  credentialId: text("credential_id").references(() => llmCredential.id, { onDelete: "set null" }),
  gatewayKeyId: text("gateway_key_id"),
  limitUsd: doublePrecision("limit_usd").notNull().default(0),
  spentUsd: doublePrecision("spent_usd").notNull().default(0),
  // Spent on keys this organization had earlier in the same month (a rebuilt firewall gets a new
  // key, and the gateway counts each key from zero). Cleared when the month turns over.
  carriedUsd: doublePrecision("carried_usd").notNull().default(0),
  state: text("state").$type<OrgAiQuotaState>().notNull().default("active"),
  lastError: text("last_error"),
  // Last attempt to create or rotate the key, so a failing gateway is not asked on every beat.
  attemptedAt: timestamp("attempted_at"),
  syncedAt: timestamp("synced_at"),
  // Highest usage alert sent this period (0, 80 or 100), reset with the period.
  alertedPercent: integer("alerted_percent").notNull().default(0),
  periodStart: timestamp("period_start"),
  // AI credit top-up dollars this period can spend after the plan's allowance: bought this month,
  // plus what was left from earlier months. On the 1st it drops by what the month used above the
  // plan (docs/features/ai-usage.md#top-ups).
  topupUsd: doublePrecision("topup_usd").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const llmCredentialRelations = relations(llmCredential, ({ many }) => ({
  bindings: many(agentLlmBinding),
}));

export const agentLlmBindingRelations = relations(agentLlmBinding, ({ one }) => ({
  vm: one(vm, { fields: [agentLlmBinding.vmId], references: [vm.id] }),
  credential: one(llmCredential, { fields: [agentLlmBinding.credentialId], references: [llmCredential.id] }),
}));

/**
 * `ok` = the gateway account has credit above the low-water mark; `low` = under it but above
 * zero; `empty` = nothing left, so every organization on the included tokens is refused;
 * `unknown` = the balance could not be read.
 */
export type GatewayCreditState = "ok" | "low" | "empty" | "unknown";

/**
 * ControlClaw's OWN credit at the Vercel AI Gateway — one row for the whole deployment, not one
 * per organization (docs/features/included-ai-tokens.md, docs/ops/ai-gateway-credit.md).
 *
 * The included tokens are all drawn against a single prepaid balance on our gateway team. When it
 * hits zero the gateway answers every call with a 402, for every organization at once, and until
 * this table existed nothing noticed: the console showed an allowance with plenty left and the
 * only signal was an agent repeating the gateway's billing error to whoever it was talking to.
 *
 * Two things write here: a 15-minute cron that reads the balance, and a firewall that saw a 402
 * the gateway refused on our account rather than on that organization's budget.
 */
export const gatewayCredit = pgTable("gateway_credit", {
  /** Always `GATEWAY_CREDIT_ROW`: one deployment, one gateway team, one balance. */
  id: text("id").primaryKey(),
  balanceUsd: doublePrecision("balance_usd"),
  totalUsedUsd: doublePrecision("total_used_usd"),
  state: text("state").$type<GatewayCreditState>().notNull().default("unknown"),
  /** When the balance was last read, successfully or not. */
  checkedAt: timestamp("checked_at"),
  /** Why the last read failed, null when it worked. Operator-facing; no token in it. */
  lastError: text("last_error"),
  /** The state ops was last emailed about, and when, so a long outage is one email a day. */
  alertedState: text("alerted_state").$type<GatewayCreditState>(),
  alertedAt: timestamp("alerted_at"),
  /** The last 402 a firewall attributed to our account, and how many it had seen. */
  refusalAt: timestamp("refusal_at"),
  refusalCount: integer("refusal_count").notNull().default(0),
  /** Which firewall reported it. Operator-facing; the console never shows it. */
  refusalBoxId: text("refusal_box_id"),
  /**
   * Consecutive failed reads, and when the current run of them started. A token that expired on a
   * quiet day stops key management for every organization as well as this check, so a balance that
   * stays unreadable is an alert of its own rather than a log line nobody reads.
   */
  readFailures: integer("read_failures").notNull().default(0),
  failingSince: timestamp("failing_since"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

/**
 * This database's own id: one row (`id = "self"`), made the first time a dev process needs it and
 * never changed. Outside production and previews it is appended to the AI Gateway key namespace
 * (`app/(llm)/lib/gateway-key-namespace.ts`), so two dev databases that share a `.env` never
 * sweep each other's keys. Production and previews never read it. Not a secret.
 */
export const gatewayKeyNamespace = pgTable("gateway_key_namespace", {
  id: text("id").primaryKey(),
  instanceId: text("instance_id").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
