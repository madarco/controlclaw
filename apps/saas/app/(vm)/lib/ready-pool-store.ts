import "server-only";
import { and, count, desc, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { readyPoolSettings as settings, readyPoolConfig as config, readyPoolPair as pair, readyPoolBox as box, readyPoolEvent as event } from "@/lib/db/schema/ready-pool";
import { LOCATIONS } from "./box-sizes";
import { readyPoolEnvironment, type PoolStats } from "./ready-pool";
import { organization } from "@/lib/db/schema/auth";

export async function initializeReadyPool(environment = readyPoolEnvironment()) {
  if (!environment) return null;
  await db.insert(settings).values({ environment }).onConflictDoNothing();
  await db.insert(config).values(LOCATIONS.flatMap((l) => (["small", "standard"] as const).map((size) => ({
    id: cuid(), environment, size, location: l.id,
  })))).onConflictDoNothing();
  return environment;
}

export async function poolEvent(environment: string, kind: string, fields: Partial<typeof event.$inferInsert> = {}) {
  const id = fields.organizationId && ["requested", "claimed", "miss"].includes(kind)
    ? `${kind}:${environment}:${fields.organizationId}` : cuid();
  await db.insert(event).values({ ...fields, id, environment, kind }).onConflictDoNothing();
}

export async function getPoolStats(environment: string, size: string, location: string, now = new Date()): Promise<PoolStats> {
  const since = new Date(now.getTime() - 7 * 24 * 3600_000);
  const [events, levels, signups] = await Promise.all([
    db.select({ hour: sql<string>`to_char(date_trunc('hour', ${event.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:00:00"Z"')`,
      kind: event.kind, count: count() }).from(event).where(and(eq(event.environment, environment), eq(event.size, size),
      eq(event.location, location), gte(event.createdAt, since))).groupBy(sql`1`, event.kind),
    db.select({ state: pair.state, count: count() }).from(pair).where(and(eq(pair.environment, environment),
      eq(pair.size, size as "small" | "standard"), eq(pair.location, location as typeof pair.$inferSelect.location))).groupBy(pair.state),
    // Organization creation is a signup signal. Pool demand remains environment-scoped below.
    db.select({ hour: sql<string>`to_char(date_trunc('hour', ${organization.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:00:00"Z"')`, count: count() })
      .from(organization).where(gte(organization.createdAt, since)).groupBy(sql`1`),
  ]);
  const hourly = new Map<string, PoolStats["hourly"][number]>();
  const bucket = (hour: string) => {
    if (!hourly.has(hour)) hourly.set(hour, { hour, signups: 0, paidRequests: 0, claims: 0, misses: 0, failures: 0 });
    return hourly.get(hour)!;
  };
  for (const r of signups) bucket(r.hour).signups = Number(r.count);
  for (const r of events) {
    const key = ({ requested: "paidRequests", claimed: "claims", miss: "misses", failed: "failures" } as const)[r.kind as "requested"];
    if (key) bucket(r.hour)[key] = Number(r.count);
  }
  const level: PoolStats["level"] = { creating: 0, warming: 0, ready: 0, claimed: 0, retiring: 0 };
  for (const r of levels) if (r.state in level) level[r.state as keyof typeof level] = Number(r.count);
  return { asOf: now.toISOString(), hourly: [...hourly.values()].sort((a, b) => a.hour.localeCompare(b.hour)), level };
}

/** No secret columns in the operator response, including token hashes. */
export async function readyPoolStatus() {
  const environment = await initializeReadyPool();
  if (!environment) return { environment: null, enabled: false, configurations: [], pairs: [], claims: [], lastReconciledAt: null, lastError: null };
  const [state, configurations, pairs, claims] = await Promise.all([
    db.query.readyPoolSettings.findFirst({ where: eq(settings.environment, environment) }),
    db.select().from(config).where(eq(config.environment, environment)).orderBy(config.location, config.size),
    db.select({ id: pair.id, size: pair.size, location: pair.location, state: pair.state, imageId: pair.imageId,
      ansibleCommit: pair.ansibleCommit, createdAt: pair.createdAt, readyAt: pair.readyAt, expiresAt: pair.expiresAt,
      error: pair.error, hourlyCents: pair.hourlyCents }).from(pair).where(and(eq(pair.environment, environment),
        inArray(pair.state, ["creating", "warming", "ready", "claimed", "retiring"]))).orderBy(pair.createdAt).limit(100),
    // Claims leave the inventory once they finish, so the last few are listed with how they ended.
    db.select({ id: pair.id, size: pair.size, location: pair.location, state: pair.state, claimedAt: pair.claimedAt,
      finishedAt: pair.finishedAt, error: pair.error, errorDetail: pair.errorDetail, failedCode: event.code }).from(pair)
      // Only the claim watcher writes this event, when it fails the claim; `error` alone may be a later pass's.
      .leftJoin(event, eq(event.id, sql`'claim-failed:' || ${pair.id}`))
      .where(and(eq(pair.environment, environment), isNotNull(pair.claimedAt))).orderBy(desc(pair.claimedAt)).limit(10),
  ]);
  // Pool events are pruned after 30 days; a failed claim also keeps `errorDetail`, written only when it fails.
  return { environment, enabled: state!.enabled, configurations, pairs,
    claims: claims.map((c) => ({ ...c, failedCode: c.failedCode ?? (c.errorDetail ? c.error : null) })),
    lastReconciledAt: state!.lastReconciledAt, lastError: state!.lastError };
}

export async function setPoolTarget(input: { size: "small" | "standard"; location: typeof config.$inferSelect.location; targetCount: number }) {
  const environment = await initializeReadyPool();
  if (!environment) throw new Error("A unique READY_POOL_ENVIRONMENT is required outside production");
  if (!Number.isInteger(input.targetCount) || input.targetCount < 0 || input.targetCount > 4) throw new Error("Target must be between 0 and 4 pairs");
  await db.transaction(async (tx) => {
    const [state] = await tx.select().from(settings).where(eq(settings.environment, environment)).for("update");
    const rows = await tx.select().from(config).where(eq(config.environment, environment));
    if (rows.reduce((n, r) => n + (r.size === input.size && r.location === input.location ? input.targetCount : r.targetCount), 0) > state.maxPairs)
      throw new Error(`This environment allows at most ${state.maxPairs} target pairs`);
    await tx.update(config).set({ targetCount: input.targetCount, nextAttemptAt: null }).where(and(eq(config.environment, environment), eq(config.size, input.size), eq(config.location, input.location)));
    if (input.targetCount > 0) await tx.update(settings).set({ enabled: true }).where(eq(settings.environment, environment));
  });
}

export async function disableReadyPool() {
  const environment = await initializeReadyPool();
  if (!environment) return;
  await db.transaction(async (tx) => {
    await tx.select().from(settings).where(eq(settings.environment, environment)).for("update");
    await tx.update(settings).set({ enabled: false, generation: sql`${settings.generation} + 1` }).where(eq(settings.environment, environment));
    await tx.update(config).set({ targetCount: 0 }).where(eq(config.environment, environment));
    await tx.update(pair).set({ state: "retiring", error: "disabled" }).where(and(eq(pair.environment, environment), inArray(pair.state, ["creating", "warming", "ready"])));
    await tx.update(box).set({ tokenHash: null }).where(and(eq(box.environment, environment), inArray(box.pairId,
      tx.select({ id: pair.id }).from(pair).where(and(eq(pair.environment, environment), eq(pair.state, "retiring"))))));
  });
}
