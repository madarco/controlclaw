import "server-only";
import { and, desc, eq, gte, inArray, lt, min, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { agentActivity } from "@/lib/db/schema/activity";
import { llmRunUsage, llmUsageHourly } from "@/lib/db/schema/ai-usage";
import { llmCredential, orgAiQuota } from "@/lib/db/schema/llm";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { costUsd, forecast, priceOf, PRICES_TAKEN_AT, TOPUP_AMOUNTS_USD, weightedTokens, type LlmUsageBilling } from "./ai-usage";
import type { AiUsageData, UsageCell, UsageEntity, UsageKey, UsageKeyKind, UsageMonth, UsageRun } from "./ai-usage.schema";
import { monthQuotaUse, quotaSamples, RUN_RETENTION_DAYS, SAMPLE_RETENTION_DAYS, USAGE_RETENTION_MONTHS } from "./ai-quota-samples.server";
import { listTopups } from "./ai-topups.server";
import { billing } from "@/lib/billing/server";
import { budgetUsdFor, nextResetAt, TOKENS_PER_USD, tokensForUsd } from "./included-ai";
import { runGetIncludedAi } from "./included-ai.server";
import { catalogEntry, llmProviderSchema } from "./llm.schema";

/**
 * The AI usage page (docs/features/ai-usage.md): a month's usage from what the boxes report
 * (`llm_usage_hourly`), priced from the table, and the included tokens from the gateway read (this
 * month) or the hourly samples (an earlier one).
 */

const DAY_MS = 24 * 60 * 60_000;
/** The one entity that stands for the organization's firewall, whichever box it is now. */
export const FIREWALL_ENTITY = "fw";
const RUNS_SHOWN = 10;

/** The key a row was paid with: one per credential provider in an organization. */
function keyIdOf(billing: LlmUsageBilling, credentialProvider: string | null, provider: string): string {
  if (billing === "included") return "included";
  return credentialProvider ?? `other:${provider}`;
}

function keyKind(billing: LlmUsageBilling): UsageKeyKind {
  return billing === "included" ? "incl" : billing === "subscription" ? "sub" : billing === "key" ? "api" : "other";
}

/** "ChatGPT subscription", "Anthropic API key", "Included AI tokens". */
function keyName(id: string, billing: LlmUsageBilling, provider: string): string {
  if (id === "included") return "Included AI tokens";
  const parsed = llmProviderSchema.safeParse(id);
  if (!parsed.success) return `${provider} (custom)`;
  if (parsed.data === "openai_codex") return "ChatGPT subscription";
  if (parsed.data === "anthropic") return billing === "subscription" ? "Claude subscription" : "Anthropic API key";
  if (parsed.data === "vercel_gateway") return "Vercel AI Gateway";
  return `${catalogEntry(parsed.data).name} API key`;
}

type RunPart = typeof llmRunUsage.$inferSelect;

const monthKey = (d: Date) => d.toISOString().slice(0, 7);

/** The first of `month` (`2026-10`) in UTC, when it is this month or one of the 12 before it; else null. */
export function keptMonthStart(month: string, now: Date): Date | null {
  const m = month.match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  const start = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1));
  const current = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const oldest = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (USAGE_RETENTION_MONTHS - 1), 1));
  return start > current || start < oldest ? null : start;
}

/** What the MCP tools say for a month that is not kept, rather than answer with another month's. */
export const MONTH_NOT_KEPT = "No usage is kept for that month. Ask for this month or one of the 12 before it (YYYY-MM).";

/** The months to pick from, newest first: this one, back to the oldest with usage, within the 13 kept. */
function monthOptions(current: Date, oldestRow: Date | null): string[] {
  const out = [monthKey(current)];
  if (!oldestRow) return out;
  for (let i = 1; i < USAGE_RETENTION_MONTHS; i++) {
    const m = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() - i, 1));
    if (m < new Date(Date.UTC(oldestRow.getUTCFullYear(), oldestRow.getUTCMonth(), 1))) break;
    out.push(monthKey(m));
  }
  return out;
}

export async function readAiUsage(
  organizationId: string,
  memberRole: MemberRole,
  opts: { agentId?: string; month?: string } = {},
  now: Date = new Date(),
): Promise<AiUsageData> {
  const canSeeCost = hasPermission(memberRole, "viewBillingPage");
  const canBuy = hasPermission(memberRole, "manageBilling");
  const currentStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  // A month that is not kept (a link from long ago, a typo) shows this month; the tools refuse it first.
  const monthStart = (opts.month ? keptMonthStart(opts.month, now) : null) ?? currentStart;
  const current = monthStart.getTime() === currentStart.getTime();
  const resetAt = nextResetAt(monthStart);
  const monthDays = Math.round((resetAt.getTime() - monthStart.getTime()) / DAY_MS);
  // An earlier month is over: its last day, all of it gone, so every forecast is what was used.
  const day = current ? now.getUTCDate() : monthDays;
  const runsCutoff = new Date(now.getTime() - RUN_RETENTION_DAYS * DAY_MS);
  const month: UsageMonth = {
    key: monthKey(monthStart),
    current,
    options: [],
    runsKept: runsCutoff <= monthStart ? "all" : runsCutoff >= resetAt ? "none" : "part",
    runsFrom: runsCutoff > monthStart && runsCutoff < resetAt ? runsCutoff.toISOString() : null,
  };

  const dayOf = sql<number>`extract(day from ${llmUsageHourly.hour})::int`;
  const [rows, agents, credentials, included, quota, samples, topups, oldest, pastQuota] = await Promise.all([
    db
      .select({
        vmId: llmUsageHourly.vmId,
        source: llmUsageHourly.source,
        provider: llmUsageHourly.provider,
        model: llmUsageHourly.model,
        activity: llmUsageHourly.activity,
        billing: llmUsageHourly.billing,
        credentialProvider: llmUsageHourly.credentialProvider,
        d: dayOf,
        calls: sql<number>`sum(${llmUsageHourly.calls})::float8`,
        inp: sql<number>`sum(${llmUsageHourly.inputTokens})::float8`,
        out: sql<number>`sum(${llmUsageHourly.outputTokens})::float8`,
        cr: sql<number>`sum(${llmUsageHourly.cacheReadTokens})::float8`,
        cw: sql<number>`sum(${llmUsageHourly.cacheWriteTokens})::float8`,
      })
      .from(llmUsageHourly)
      .where(
        and(
          eq(llmUsageHourly.organizationId, organizationId),
          gte(llmUsageHourly.hour, monthStart),
          lt(llmUsageHourly.hour, resetAt),
          ...(opts.agentId ? [eq(llmUsageHourly.vmId, opts.agentId)] : []),
        ),
      )
      .groupBy(llmUsageHourly.vmId, llmUsageHourly.source, llmUsageHourly.provider, llmUsageHourly.model, llmUsageHourly.activity, llmUsageHourly.billing, llmUsageHourly.credentialProvider, dayOf),
    db
      .select({ id: vm.id, name: vm.name, metadata: vmConfig.metadata })
      .from(vm)
      .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
      .where(and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"))),
    db.select({ provider: llmCredential.provider, hint: llmCredential.hint }).from(llmCredential).where(eq(llmCredential.organizationId, organizationId)),
    runGetIncludedAi(organizationId, memberRole, now),
    db.query.orgAiQuota.findFirst({ where: eq(orgAiQuota.organizationId, organizationId), columns: { state: true, gatewayKeyId: true, spentUsd: true } }),
    current ? quotaSamples(organizationId, now) : Promise.resolve([]),
    canSeeCost ? listTopups(organizationId) : Promise.resolve([]),
    db
      .select({ hour: min(llmUsageHourly.hour) })
      .from(llmUsageHourly)
      .where(eq(llmUsageHourly.organizationId, organizationId))
      .then((r) => r[0]?.hour ?? null),
    current ? Promise.resolve(null) : monthQuotaUse(organizationId, monthStart, resetAt),
  ]);
  month.options = monthOptions(currentStart, oldest);
  if (!month.options.includes(month.key)) month.options.push(month.key);

  const keys = new Map<string, UsageKey>();
  const hints = new Map<string, string | null>(credentials.map((c) => [c.provider as string, c.hint]));
  const entities = new Map<string, UsageEntity>(
    agents.map((a) => [a.id, { id: a.id, name: (a.metadata as { displayName?: string } | null)?.displayName || a.name, src: "agent" as const }]),
  );
  let attributedIncludedUsd = 0;
  const cells: UsageCell[] = rows.map((r) => {
    const k = keyIdOf(r.billing, r.credentialProvider, r.provider);
    if (!keys.has(k)) {
      // A login's hint is its account email: owners and admins only, like the rest of billing.
      const hint = hints.get(k);
      const mask = k === "included" ? "ControlClaw" : canSeeCost && hint ? (k === "openai_codex" ? hint : `…${hint}`) : null;
      keys.set(k, { id: k, name: keyName(k, r.billing, r.provider), mask, kind: keyKind(r.billing) });
    }
    const fw = r.source === "firewall";
    const e = fw ? FIREWALL_ENTITY : r.vmId;
    if (fw) entities.set(FIREWALL_ENTITY, { id: FIREWALL_ENTITY, name: "Firewall", src: "fw" });
    else if (!entities.has(e)) entities.set(e, { id: e, name: "Deleted agent", src: "agent", deleted: true });
    const tokens = { input: Number(r.inp), output: Number(r.out), cacheRead: Number(r.cr), cacheWrite: Number(r.cw) };
    const api = costUsd(priceOf(r.provider, r.model)?.price ?? null, tokens);
    if (r.billing === "included" && api !== null) attributedIncludedUsd += api;
    return {
      e,
      k,
      m: r.model,
      a: r.activity || "other",
      d: Number(r.d),
      calls: Number(r.calls),
      inp: tokens.input,
      out: tokens.output,
      cached: tokens.cacheRead + tokens.cacheWrite,
      api: canSeeCost && api !== null ? Math.round(api * 1e6) / 1e6 : null,
    };
  });

  const on = included.available && (included.state === "active" || included.state === "exhausted" || included.state === "starting");
  const availableUsd = included.includedTokens ? budgetUsdFor(included.includedTokens) + included.topupTokens / TOKENS_PER_USD : 0;
  const f = on && current ? forecast({ samples, now: now.getTime(), usedUsd: included.usedTokens / TOKENS_PER_USD, availableUsd, resetAt: resetAt.getTime() }) : null;

  const agentRunData =
    opts.agentId && month.runsKept !== "none" ? await agentRuns(organizationId, opts.agentId, monthStart, resetAt, canSeeCost) : { runs: null, runsByActivity: null };
  // An earlier month's included use is its last hourly sample (kept 62 days); the gateway only knows
  // this month. On a plan whose tokens are given once (no reset) the samples add up across months:
  // the month's own use is its last sample less the one before it began.
  // No sample before the month: none was ever taken (0), unless the month began past the 62 days kept.
  const once = included.resetsAt === null;
  const before = pastQuota?.before ?? (monthStart.getTime() >= now.getTime() - SAMPLE_RETENTION_DAYS * DAY_MS ? 0 : null);
  const past = current
    ? undefined
    : pastQuota && (!once || before !== null)
      ? { usedTokens: tokensForUsd(pastQuota.usedUsd - (once ? (before ?? 0) : 0)), availableTokens: tokensForUsd(pastQuota.availableUsd) }
      : null;

  return {
    monthStart: monthStart.toISOString(),
    month,
    day,
    monthDays,
    // An earlier month's last day is over.
    dayFraction: current ? Math.min(1, Math.max(0, (now.getTime() - Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), day)) / DAY_MS)) : 1,
    pricesTakenAt: PRICES_TAKEN_AT,
    canSeeCost,
    canBuy,
    topupOnSale: (await billing.aiTopupConfigured()) && !!quota && quota.state !== "disabled" && included.available,
    topupAmounts: [...TOPUP_AMOUNTS_USD],
    keys: [...keys.values()],
    entities: [...entities.values()],
    cells,
    included: {
      on,
      available: included.available,
      state: included.state,
      includedTokens: included.includedTokens,
      topupTokens: included.topupTokens,
      topupLeftTokens: Math.max(0, included.topupTokens - Math.max(0, included.usedTokens - included.includedTokens)),
      usedTokens: included.usedTokens,
      resetsAt: included.resetsAt,
      // Only on the whole organization's page: one agent's cells are not the month's included use.
      // A once-only plan's used tokens are every month's; this month's are what the key spent since the 1st.
      otherTokens:
        opts.agentId || past === null
          ? 0
          : Math.max(
              0,
              (past ? past.usedTokens : included.resetsAt === null ? tokensForUsd(quota?.gatewayKeyId ? quota.spentUsd : 0) : included.usedTokens) - weightedTokens(attributedIncludedUsd),
            ),
      forecast: f,
      ...(current ? {} : { past }),
    },
    // This month lists every top-up (what is left of one carries over); an earlier month, its own.
    topups: topups.filter((t) => current || (t.createdAt >= monthStart && t.createdAt < resetAt)).map((t) => ({ id: t.id, creditUsd: t.creditUsd, createdAt: t.createdAt.toISOString() })),
    ...agentRunData,
    reporting: rows.length > 0,
  };
}

/** One agent's runs that used the most in the month, titled from the activity log (owners and admins). */
async function agentRuns(organizationId: string, vmId: string, since: Date, until: Date, canSeeCost: boolean): Promise<{ runs: UsageRun[] | null; runsByActivity: Record<string, number> | null }> {
  const mine = and(eq(llmRunUsage.organizationId, organizationId), eq(llmRunUsage.vmId, vmId), gte(llmRunUsage.at, since), lt(llmRunUsage.at, until));
  const tokens = sql<number>`sum(${llmRunUsage.inputTokens} + ${llmRunUsage.outputTokens} + ${llmRunUsage.cacheReadTokens} + ${llmRunUsage.cacheWriteTokens})::float8`;
  const [byActivity, top] = await Promise.all([
    db
      .select({ activity: llmRunUsage.activity, runs: sql<number>`count(distinct ${llmRunUsage.runId})::int` })
      .from(llmRunUsage)
      .where(mine)
      .groupBy(llmRunUsage.activity),
    db
      .select({ runId: llmRunUsage.runId, tokens, at: sql<string>`max(${llmRunUsage.at})::text` })
      .from(llmRunUsage)
      .where(mine)
      .groupBy(llmRunUsage.runId)
      .orderBy(desc(tokens))
      .limit(RUNS_SHOWN),
  ]);
  // No run ids from this agent's OpenClaw: the page says so instead of an empty table.
  if (!byActivity.length) return { runs: null, runsByActivity: null };
  const ids = top.map((r) => r.runId);
  const [parts, titled]: [RunPart[], Array<{ runId: string; title: string | null }>] = await Promise.all([
    ids.length ? db.select().from(llmRunUsage).where(and(mine, inArray(llmRunUsage.runId, ids))) : Promise.resolve([]),
    // Run titles are a person's words: owners and admins only, as on the Home tab.
    ids.length && canSeeCost
      ? db
          .select({ runId: sql<string>`${agentActivity.detail}->>'runId'`, title: sql<string | null>`${agentActivity.detail}->>'title'` })
          .from(agentActivity)
          .where(and(eq(agentActivity.organizationId, organizationId), eq(agentActivity.vmId, vmId), eq(agentActivity.source, "agent_run"), inArray(sql`${agentActivity.detail}->>'runId'`, ids)))
      : Promise.resolve([]),
  ]);
  const titleOf = new Map(titled.filter((t) => t.title).map((t) => [t.runId, t.title]));
  const runs = top.map((r) => {
    const own = parts.filter((p) => p.runId === r.runId);
    // The model that did most of the run names it; its key is that model's.
    const main = own.reduce<RunPart | undefined>((a, b) => (!a || b.inputTokens + b.outputTokens > a.inputTokens + a.outputTokens ? b : a), undefined);
    let api: number | null = 0;
    for (const p of own) {
      const c = costUsd(priceOf(p.provider, p.model)?.price ?? null, { input: p.inputTokens, output: p.outputTokens, cacheRead: p.cacheReadTokens, cacheWrite: p.cacheWriteTokens });
      api = c === null || api === null ? null : api + c;
    }
    return {
      runId: r.runId,
      title: titleOf.get(r.runId) ?? null,
      activity: main?.activity || "other",
      at: new Date(`${r.at.replace(" ", "T")}Z`).toISOString(),
      key: main ? keyIdOf(main.billing, main.credentialProvider, main.provider) : "",
      model: main?.model ?? "",
      tokens: Number(r.tokens),
      api: canSeeCost ? api : null,
    };
  });
  return { runs, runsByActivity: Object.fromEntries(byActivity.map((b) => [b.activity || "other", b.runs])) };
}
