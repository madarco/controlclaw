import "server-only";
import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { agentLlmBinding, llmCredential } from "@/lib/db/schema/llm";
import { llmRunUsage, llmUsageHourly } from "@/lib/db/schema/ai-usage";
// Type only: the registry imports this file, so a value import would be a cycle.
import type { ActivitySink } from "@/app/(vm)/lib/activity-sinks";
import { billingOf, credentialProviderOf, type UsageCredentials } from "./ai-usage";

/**
 * `llm_usage` records (docs/features/ai-usage.md): tokens per hour and model, from an agent (what
 * OpenClaw recorded for its model calls) or a firewall (its own AI review and content-rule calls).
 * Each record is the hour's total for its key, so the row is replaced, never added to: a batch
 * sent twice, or sent again after the box restarted, counts once. Counts only: no text.
 */

const HOUR_MS = 60 * 60_000;
/** An agent keeps 48 hours of buckets; a firewall that was cut off a while sends older ones. */
const MAX_AGE_MS = 7 * 24 * HOUR_MS;
const count = z.number().int().min(0).max(1e13);

/**
 * What tells an agent's calls apart: the organization's credentials that are not removed, the ones
 * the agent is bound to, and every credential's kind (`token` is a Claude subscription, `oauth` a
 * sign-in), removed ones too, since a box reports up to a week late.
 */
async function usageCredentials(organizationId: string, agentVmId: string | null): Promise<UsageCredentials & { kinds: Map<string, string> }> {
  const [creds, bindings] = await Promise.all([
    db
      .select({ provider: llmCredential.provider, kind: llmCredential.kind, state: llmCredential.state })
      .from(llmCredential)
      .where(eq(llmCredential.organizationId, organizationId)),
    agentVmId
      ? db
          .select({ provider: llmCredential.provider, role: agentLlmBinding.role })
          .from(agentLlmBinding)
          .innerJoin(llmCredential, eq(llmCredential.id, agentLlmBinding.credentialId))
          .where(and(eq(agentLlmBinding.vmId, agentVmId), isNotNull(agentLlmBinding.role), ne(agentLlmBinding.state, "removed")))
      : [],
  ]);
  return {
    org: new Map(creds.filter((c) => c.state !== "removed").map((c) => [c.provider, c.kind])),
    agent: new Map(bindings.map((b) => [b.provider, b.role ?? ""])),
    kinds: new Map(creds.map((c) => [c.provider, c.kind])),
  };
}

export const llmUsageRecordSchema = z
  .object({
    source: z.literal("llm_usage"),
    /** Start of the hour, epoch ms on the box's clock. */
    hour: z.number().finite().positive(),
    provider: z.string().min(1).max(64),
    api: z.string().max(64).default(""),
    model: z.string().min(1).max(160),
    /** An agent's kind of session, or a firewall's kind of check (`llm_usage_hourly.activity`). */
    activity: z
      .string()
      .max(32)
      .regex(/^[a-z_]*$/)
      .default("")
      .catch(""),
    calls: count,
    input: count,
    output: count,
    cache_read: count.default(0),
    cache_write: count.default(0),
    cost_usd: z.number().finite().min(0).max(1e7).nullish().catch(null),
  })
  .strip();
export type LlmUsageRecord = z.infer<typeof llmUsageRecordSchema>;

export const llmUsageSink: ActivitySink<LlmUsageRecord> = {
  source: "llm_usage",
  schema: llmUsageRecordSchema,
  roles: ["openclaw", "mitm"],
  async write(records, ctx) {
    // One row per key: the last record for it in the batch is the newest total.
    const rows = new Map<string, LlmUsageRecord & { hourAt: Date }>();
    for (const r of records) {
      // A box clock a little ahead files into our current hour; far behind is dropped.
      const hour = Math.floor(Math.min(r.hour, ctx.now) / HOUR_MS) * HOUR_MS;
      if (ctx.now - hour > MAX_AGE_MS) continue;
      rows.set(`${hour}|${r.provider}|${r.api}|${r.model}|${r.activity}`, { ...r, hourAt: new Date(hour) });
    }
    if (!rows.size) return 0;
    const source = ctx.role === "mitm" ? "firewall" : "agent";
    const creds = await usageCredentials(ctx.organizationId, source === "agent" ? ctx.vmId : null);
    const values = [...rows.values()].map((r) => {
      // The firewall sends the console's provider names: no binding to read.
      const credentialProvider = credentialProviderOf(r.provider, r.api, source === "agent" ? creds : undefined);
      return {
        organizationId: ctx.organizationId,
        vmId: ctx.vmId,
        source,
        hour: r.hourAt,
        provider: r.provider,
        api: r.api,
        model: r.model,
        activity: r.activity,
        billing: billingOf(credentialProvider, credentialProvider ? creds.kinds.get(credentialProvider) : null),
        credentialProvider,
        calls: r.calls,
        inputTokens: r.input,
        outputTokens: r.output,
        cacheReadTokens: r.cache_read,
        cacheWriteTokens: r.cache_write,
        reportedCostUsd: r.cost_usd ?? null,
        updatedAt: new Date(ctx.now),
      };
    });
    const written = await db
      .insert(llmUsageHourly)
      .values(values)
      .onConflictDoUpdate({
        target: [llmUsageHourly.organizationId, llmUsageHourly.vmId, llmUsageHourly.hour, llmUsageHourly.provider, llmUsageHourly.api, llmUsageHourly.model, llmUsageHourly.activity],
        // The hour's total from the box. Who paid is kept from the first time: a key replaced later
        // in the hour does not rewrite it.
        set: {
          calls: sql`excluded.calls`,
          inputTokens: sql`excluded.input_tokens`,
          outputTokens: sql`excluded.output_tokens`,
          cacheReadTokens: sql`excluded.cache_read_tokens`,
          cacheWriteTokens: sql`excluded.cache_write_tokens`,
          reportedCostUsd: sql`excluded.reported_cost_usd`,
          updatedAt: sql`excluded.updated_at`,
        },
      })
      .returning({ hour: llmUsageHourly.hour });
    return written.length;
  },
};

/** `llm_run_usage`: one run's total per model, from an agent whose OpenClaw names each call's run. */
export const llmRunUsageRecordSchema = z
  .object({
    source: z.literal("llm_run_usage"),
    run_id: z.string().min(1).max(128),
    provider: z.string().min(1).max(64),
    model: z.string().min(1).max(160),
    activity: z.string().max(32).regex(/^[a-z_]*$/).default("").catch(""),
    /** The run's newest call, epoch ms on the box's clock. */
    at: z.number().finite().positive(),
    calls: count,
    input: count,
    output: count,
    cache_read: count.default(0),
    cache_write: count.default(0),
  })
  .strip();
export type LlmRunUsageRecord = z.infer<typeof llmRunUsageRecordSchema>;

export const llmRunUsageSink: ActivitySink<LlmRunUsageRecord> = {
  source: "llm_run_usage",
  schema: llmRunUsageRecordSchema,
  roles: ["openclaw"],
  async write(records, ctx) {
    const rows = new Map<string, LlmRunUsageRecord>();
    for (const r of records) if (ctx.now - r.at <= MAX_AGE_MS) rows.set(`${r.run_id}|${r.provider}|${r.model}`, r);
    if (!rows.size) return 0;
    const creds = await usageCredentials(ctx.organizationId, ctx.vmId);
    const values = [...rows.values()].map((r) => {
      const credentialProvider = credentialProviderOf(r.provider, "", creds);
      return {
        organizationId: ctx.organizationId,
        vmId: ctx.vmId,
        runId: r.run_id,
        provider: r.provider,
        model: r.model,
        activity: r.activity,
        billing: billingOf(credentialProvider, credentialProvider ? creds.kinds.get(credentialProvider) : null),
        credentialProvider,
        at: new Date(Math.min(r.at, ctx.now)),
        calls: r.calls,
        inputTokens: r.input,
        outputTokens: r.output,
        cacheReadTokens: r.cache_read,
        cacheWriteTokens: r.cache_write,
      };
    });
    const written = await db
      .insert(llmRunUsage)
      .values(values)
      .onConflictDoUpdate({
        target: [llmRunUsage.organizationId, llmRunUsage.vmId, llmRunUsage.runId, llmRunUsage.provider, llmRunUsage.model],
        set: {
          at: sql`excluded.at`,
          calls: sql`excluded.calls`,
          inputTokens: sql`excluded.input_tokens`,
          outputTokens: sql`excluded.output_tokens`,
          cacheReadTokens: sql`excluded.cache_read_tokens`,
          cacheWriteTokens: sql`excluded.cache_write_tokens`,
        },
      })
      .returning({ runId: llmRunUsage.runId });
    return written.length;
  },
};
