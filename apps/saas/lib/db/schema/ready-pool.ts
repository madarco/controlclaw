import { boolean, check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { HetznerLocation } from "@/app/(vm)/lib/box-sizes";

export type PoolPublicFacts = { vmPublicKey: string; tangThumbprint?: string; ca?: { cert: string; signature: string } };

export type PoolSize = "small" | "standard";
export type PoolRole = "openclaw" | "mitm";
export type PoolState = "creating" | "warming" | "ready" | "claimed" | "active" | "retiring" | "deleted" | "fallback";

export const readyPoolSettings = pgTable("ready_pool_settings", {
  environment: text().primaryKey(),
  enabled: boolean().notNull().default(false),
  generation: integer().notNull().default(0),
  maxPairs: integer().notNull().default(4),
  maxHourlyCents: integer().notNull().default(50),
  leaseOwner: text(),
  leaseExpiresAt: timestamp(),
  lastReconciledAt: timestamp(),
  lastError: text(),
});

export const readyPoolConfig = pgTable("ready_pool_config", {
  id: text().primaryKey(),
  environment: text().notNull(),
  size: text().$type<PoolSize>().notNull(),
  location: text().$type<HetznerLocation>().notNull(),
  targetCount: integer().notNull().default(0),
  maxAgeHours: integer().notNull().default(72),
  lastTopUpAt: timestamp(),
  lastSuccessAt: timestamp(),
  lastError: text(),
  failures: integer().notNull().default(0),
  nextAttemptAt: timestamp(),
}, (t) => [
  uniqueIndex("ready_pool_config_placement").on(t.environment, t.size, t.location),
  check("ready_pool_target_bounds", sql`${t.targetCount} between 0 and 4`),
  check("ready_pool_size", sql`${t.size} in ('small', 'standard')`),
  check("ready_pool_age_bounds", sql`${t.maxAgeHours} between 1 and 168`),
]);

export const readyPoolPair = pgTable("ready_pool_pair", {
  id: text().primaryKey(),
  environment: text().notNull(),
  configId: text().notNull().references(() => readyPoolConfig.id),
  size: text().$type<PoolSize>().notNull(),
  location: text().$type<HetznerLocation>().notNull(),
  state: text().$type<PoolState>().notNull().default("creating"),
  generation: integer().notNull(),
  imageId: integer().notNull(),
  ansibleCommit: text().notNull(),
  ansibleRepo: text().notNull(),
  ansibleBranch: text().notNull(),
  networkId: integer().unique(),
  quarantineFirewallId: integer(),
  hourlyCents: integer().notNull().default(0),
  // Historical claim references deliberately survive VM/org deletion. They are not authorization.
  organizationId: text(),
  agentVmId: text(),
  firewallVmId: text(),
  claimInput: jsonb().$type<{ name: string; config?: { template?: string; channels?: string[]; displayName?: string } | null }>(),
  handoffEnabled: boolean().notNull().default(false),
  error: text(),
  /** A failed claim's last step on each box, in words (`describeClaimProgress`). */
  errorDetail: text(),
  createdAt: timestamp().notNull().defaultNow(),
  readyAt: timestamp(),
  expiresAt: timestamp().notNull(),
  claimedAt: timestamp(),
  finishedAt: timestamp(),
  claimLeaseOwner: text(),
  claimLeaseExpiresAt: timestamp(),
}, (t) => [
  index("ready_pool_available").on(t.environment, t.state, t.size, t.location),
  // The admin page's recent claims.
  index("ready_pool_claims").on(t.environment, t.claimedAt),
  uniqueIndex("ready_pool_org_claim").on(t.environment, t.organizationId),
]);

export const readyPoolBox = pgTable("ready_pool_box", {
  id: text().primaryKey(),
  pairId: text().notNull().references(() => readyPoolPair.id, { onDelete: "cascade" }),
  environment: text().notNull(),
  role: text().$type<PoolRole>().notNull(),
  serverId: integer().unique(),
  primaryIpId: integer(),
  ipv4: text(),
  privateIp: text(),
  serverType: text(),
  diskGb: integer(),
  tokenHash: text(),
  tokenExpiresAt: timestamp().notNull(),
  consumedAt: timestamp(),
  lastSeenAt: timestamp(),
  ready: boolean().notNull().default(false),
  neutralName: text(),
  domainSuffix: text(),
  publicFacts: jsonb().$type<PoolPublicFacts>(),
}, (t) => [uniqueIndex("ready_pool_box_role").on(t.pairId, t.role)]);

export const readyPoolEvent = pgTable("ready_pool_event", {
  id: text().primaryKey(),
  environment: text().notNull(),
  pairId: text(),
  organizationId: text(),
  size: text(),
  location: text(),
  kind: text().notNull(),
  code: text(),
  /** A failed claim's last step on each box, as on its pair. */
  detail: text(),
  createdAt: timestamp().notNull().defaultNow(),
}, (t) => [index("ready_pool_event_window").on(t.environment, t.createdAt)]);
