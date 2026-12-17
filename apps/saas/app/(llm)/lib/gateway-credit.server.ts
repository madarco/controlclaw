import { opsRecipients } from "@/lib/ops-email";
import "server-only";
import * as React from "react";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { gatewayCredit, type GatewayCreditState } from "@/lib/db/schema/llm";
import type { vm } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import { sendEmail } from "@/lib/email";
import { GatewayCreditTemplate } from "@/lib/emails/gateway-credit";
import { gatewayKeysConfigured, readGatewayCredit } from "./ai-gateway-keys.server";
import type { FirewallCommandResultInput } from "@/app/(mitm)/lib/firewall.schema";

/**
 * ControlClaw's own credit at the Vercel AI Gateway (docs/ops/ai-gateway-credit.md).
 *
 * Every organization's included AI tokens are keys on one gateway team, and they all spend from
 * one prepaid balance. When that balance hits zero the gateway refuses every call from every
 * agent with a 402, and nothing about an organization's own allowance says why — the console
 * still shows plenty of tokens left, because there are.
 *
 * Two ways of finding out, both landing in the same single `gateway_credit` row:
 *
 *   ahead of time   a 15-minute cron reads the balance and emails ops under a threshold
 *   as it happens   a firewall saw the gateway refuse an included call on OUR account and says so
 *
 * **Only our own reading writes `state`.** A firewall belongs to one organization and is run by
 * that organization's operator, who is not trusted (docs/security-design.md); this row is global,
 * so anything a firewall could write here it could impose on every other customer. A report
 * therefore records only that it happened (`refusalAt`, `refusalCount`) and asks this module to
 * read the balance. What the balance says is what the console shows.
 *
 * A report can still pause the console, but only in the one window where our own reading cannot
 * contradict it: the last read failed, or it is older than `STALE_READ_MS`. With a healthy recent
 * reading in hand, no number of reports from any number of firewalls changes what anybody sees.
 */

/** One deployment, one gateway team, one balance. */
const ROW_ID = "default";

/** Default low-water mark in dollars; `GATEWAY_CREDIT_LOW_USD` overrides it. */
export const DEFAULT_LOW_USD = 20;

/** While ops is being emailed, one email a day is enough for a level that is not getting worse. */
const REALERT_MS = 24 * 60 * 60_000;

/**
 * How long a firewall's refusal keeps the console saying "paused" on its own. The cron clears the
 * state the moment the balance is back, so this only covers the window between a top-up and the
 * next run — and it means a stuck row un-pauses itself rather than telling every customer their
 * agents are down forever.
 */
export const PAUSE_TTL_MS = 30 * 60_000;

/**
 * How old our own reading may be before a firewall's word is allowed to stand in for it. Inside
 * this window the reading wins and reports change nothing anybody sees; outside it, or after a
 * failed read, a refusal pauses the console until the next successful read settles it.
 */
export const STALE_READ_MS = 15 * 60_000;

/** A report may not make us call the gateway more often than this, however many firewalls report. */
const REPORT_CHECK_MS = 60_000;

/**
 * How long the balance may go unreadable before ops hears about it. An access token that expires
 * on a quiet day stops every organization's key management AND this check, and the only sign is a
 * log line nobody is reading.
 */
export const READ_FAILURE_ALERT_MS = 2 * 60 * 60_000;

type Row = typeof gatewayCredit.$inferSelect;
type VmRow = typeof vm.$inferSelect;

export function lowThresholdUsd(): number {
  // Set-but-empty is the shape `env.example` ships and what clearing the variable in Vercel's
  // dashboard leaves behind, and `Number("")` is 0 — which would make `low` unreachable and
  // quietly turn the early warning off, leaving only the outage email this feature exists to
  // pre-empt. Anything that is not a positive number falls back to the default.
  const raw = Number(process.env.GATEWAY_CREDIT_LOW_USD ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_LOW_USD;
}

export { opsRecipients } from "@/lib/ops-email";

function environmentName(): string {
  return process.env.VERCEL_ENV || process.env.NODE_ENV || "local";
}

export function stateFor(balanceUsd: number, thresholdUsd: number): GatewayCreditState {
  if (balanceUsd <= 0) return "empty";
  return balanceUsd < thresholdUsd ? "low" : "ok";
}

async function readRow(): Promise<Row | undefined> {
  return db.query.gatewayCredit.findFirst({ where: eq(gatewayCredit.id, ROW_ID) });
}

async function upsert(patch: Partial<typeof gatewayCredit.$inferInsert>): Promise<void> {
  // `updatedAt` by hand: drizzle's `$onUpdate` fires on `.update()`, not on a conflict clause.
  const set = { ...patch, updatedAt: new Date() };
  await db
    .insert(gatewayCredit)
    .values({ id: ROW_ID, ...set })
    .onConflictDoUpdate({ target: gatewayCredit.id, set });
}

/**
 * Is Included AI paused because we have no credit? What the console asks, for every organization
 * at once — which is why a single firewall must not be able to answer it.
 *
 * Two ways to be true, and they are not equal. A balance we read as empty is ours and settles it.
 * A refusal reported by a firewall only counts while we have nothing better: `low` with a healthy
 * reading minutes old is money in the account, whatever one box says about one call.
 */
export function isPaused(row: Row | undefined, now: Date = new Date()): boolean {
  if (!row) return false;
  if (row.state === "empty") return true;
  const refusalAt = row.refusalAt?.getTime() ?? 0;
  if (!refusalAt || now.getTime() - refusalAt >= PAUSE_TTL_MS) return false;
  const readAt = row.checkedAt?.getTime() ?? 0;
  const readUsable = !row.lastError && readAt > 0 && now.getTime() - readAt < STALE_READ_MS;
  return !readUsable;
}

/** The last reading, for the console and the admin panel. Never shows a dollar amount to a customer. */
export async function getGatewayCredit(now: Date = new Date()): Promise<{
  state: GatewayCreditState;
  paused: boolean;
  balanceUsd: number | null;
  totalUsedUsd: number | null;
  checkedAt: string | null;
  lastError: string | null;
  refusalAt: string | null;
  refusalCount: number;
  readFailures: number;
}> {
  const row = await readRow();
  return {
    state: row?.state ?? "unknown",
    paused: isPaused(row, now),
    balanceUsd: row?.balanceUsd ?? null,
    totalUsedUsd: row?.totalUsedUsd ?? null,
    checkedAt: row?.checkedAt?.toISOString() ?? null,
    lastError: row?.lastError ?? null,
    refusalAt: row?.refusalAt?.toISOString() ?? null,
    refusalCount: row?.refusalCount ?? 0,
    readFailures: row?.readFailures ?? 0,
  };
}

/** Just the flag, which is all the customer-facing views need. One small query. */
export async function includedAiPaused(now: Date = new Date()): Promise<boolean> {
  return isPaused(await readRow(), now);
}

/** How bad each level is, for "a worse level always goes out at once". Mirrored in SQL below. */
const ALERT_RANK: Record<GatewayCreditState, number> = { ok: 0, unknown: 1, low: 2, empty: 3 };

type AlertLevel = "low" | "empty" | "unknown";

/**
 * Take the right to send this alert, atomically, before sending it.
 *
 * Two things race here: the 15-minute cron and a firewall's report, which both call the check,
 * and an Inngest retry of a run that crashed after sending. Reading `alertedAt` and then writing
 * it lets both of the first pair through; writing it only after the email means the retry sends a
 * second one. So the window is claimed with one conditional UPDATE and the email goes out only to
 * whoever the database says won.
 *
 * The condition is the alerting rule: nothing sent yet, or a day has passed, or this level is
 * worse than the one we last sent.
 */
async function claimAlert(next: AlertLevel, now: Date): Promise<boolean> {
  const since = new Date(now.getTime() - REALERT_MS);
  const claimed = await db
    .update(gatewayCredit)
    .set({ alertedState: next, alertedAt: now, updatedAt: now })
    .where(
      and(
        eq(gatewayCredit.id, ROW_ID),
        or(
          isNull(gatewayCredit.alertedAt),
          sql`${gatewayCredit.alertedAt} < ${since}`,
          sql`(case ${gatewayCredit.alertedState} when 'empty' then 3 when 'low' then 2 when 'unknown' then 1 else 0 end) < ${ALERT_RANK[next]}`,
        ),
      ),
    )
    .returning({ id: gatewayCredit.id });
  return claimed.length > 0;
}

/** Subject and body per level. `unknown` is the balance we cannot read, which is ops-only too. */
async function sendAlert(level: AlertLevel, balanceUsd: number | null, refusals: number, detail: string | null): Promise<void> {
  const threshold = lowThresholdUsd();
  const environment = environmentName();
  await emit({ type: "gateway_credit.alert", payload: { level, balanceUsd, thresholdUsd: threshold, environment, refusals, ...(detail ? { detail } : {}) } });

  const to = opsRecipients();
  if (to.length === 0) {
    // Not a failure of this run: the reading is still written and the console still pauses. But
    // the whole point of the feature is that somebody hears about it, so say so loudly — once a
    // day, on the same window as the email, rather than in every run's logs.
    console.error(`[gateway-credit] ${level}: nobody was emailed, OPS_ALERT_EMAILS is not set.`);
    return;
  }
  const subject =
    level === "empty"
      ? `[${environment}] AI Gateway credit is gone — Included AI is down`
      : level === "low"
        ? `[${environment}] AI Gateway credit is low ($${(balanceUsd ?? 0).toFixed(2)} left)`
        : `[${environment}] AI Gateway balance cannot be read`;
  const topUpUrl = `https://vercel.com/d?to=${encodeURIComponent("/[team]/~/ai-gateway/credits")}`;
  for (const address of to) {
    await sendEmail(
      address,
      subject,
      React.createElement(GatewayCreditTemplate, { level, balanceUsd, thresholdUsd: threshold, environment, refusals, topUpUrl, ...(detail ? { detail } : {}) }),
    ).catch((error) => console.error("[gateway-credit] alert email failed", { level, error }));
  }
}

export type CheckResult = { state: GatewayCreditState; balanceUsd: number | null; alerted: boolean; skipped?: "not_configured" };

/**
 * Read the balance, settle the row, alert ops. The Inngest cron calls this every 15 minutes, and
 * a firewall's refusal report calls it too.
 *
 * The reading is written BEFORE the alert is claimed and sent, so a run that dies half way leaves
 * the row right and at worst re-claims an alert that never went out.
 *
 * A read that fails leaves `unknown`, not `empty`: a gateway we cannot reach is not a gateway with
 * no money in it, and pausing every customer over a network blip would be worse than the outage
 * this is here to catch. The one exception is a balance already known to be empty, which stays
 * empty until a reading says otherwise. Failures that keep coming are their own alert.
 */
export async function runCheckGatewayCredit(now: Date = new Date()): Promise<CheckResult> {
  if (!gatewayKeysConfigured()) return { state: "unknown", balanceUsd: null, alerted: false, skipped: "not_configured" };
  const row = await readRow();
  let reading: { balanceUsd: number; totalUsedUsd: number };
  try {
    reading = await readGatewayCredit();
  } catch (error) {
    return settleFailedRead(row, (error as Error).message, now);
  }

  const state = stateFor(reading.balanceUsd, lowThresholdUsd());
  const refusals = state === "ok" ? 0 : (row?.refusalCount ?? 0);
  await upsert({
    balanceUsd: reading.balanceUsd,
    totalUsedUsd: reading.totalUsedUsd,
    state,
    checkedAt: now,
    lastError: null,
    readFailures: 0,
    failingSince: null,
    // Credit is back: forget the refusals and the alert, so the console un-pauses on this run and
    // the next outage is emailed straight away rather than waiting out yesterday's window.
    ...(state === "ok" ? { refusalAt: null, refusalCount: 0, refusalBoxId: null, alertedState: null, alertedAt: null } : {}),
  });
  if (state !== "ok") console.warn(`[gateway-credit] ${state}: $${reading.balanceUsd.toFixed(2)} left at the AI Gateway`);

  if (state === "ok") return { state, balanceUsd: reading.balanceUsd, alerted: false };
  const alerted = await claimAlert(state, now);
  if (alerted) await sendAlert(state, reading.balanceUsd, refusals, null);
  return { state, balanceUsd: reading.balanceUsd, alerted };
}

/**
 * The balance could not be read. Keep the last good figure, count the failure, and once the run of
 * failures is old enough tell ops: an expired `AI_GATEWAY_ADMIN_TOKEN` stops key management for
 * every organization as well as this check, and leaves nothing behind but a log line.
 */
async function settleFailedRead(row: Row | undefined, message: string, now: Date): Promise<CheckResult> {
  console.error("[gateway-credit] the balance could not be read", { error: message });
  // A balance we last read as empty stays empty: the console is paused because there is no money,
  // and a gateway that stops answering is no reason to tell everyone it is back. Only a reading
  // says otherwise. Any other state becomes `unknown`, which pauses nothing by itself.
  const keepEmpty = row?.state === "empty";
  const failingSince = row?.failingSince ?? now;
  await upsert({
    ...(keepEmpty ? {} : { state: "unknown" as const }),
    checkedAt: now,
    lastError: message.slice(0, 500),
    readFailures: (row?.readFailures ?? 0) + 1,
    failingSince,
  });
  const state: GatewayCreditState = keepEmpty ? "empty" : "unknown";
  if (now.getTime() - failingSince.getTime() < READ_FAILURE_ALERT_MS) return { state, balanceUsd: row?.balanceUsd ?? null, alerted: false };
  const alerted = await claimAlert("unknown", now);
  if (alerted) {
    const minutes = Math.round((now.getTime() - failingSince.getTime()) / 60_000);
    await sendAlert("unknown", row?.balanceUsd ?? null, row?.refusalCount ?? 0, `The balance has been unreadable for ${minutes} minutes (${(row?.readFailures ?? 0) + 1} attempts). Last error: ${message.slice(0, 200)}`);
  }
  return { state, balanceUsd: row?.balanceUsd ?? null, alerted };
}

/**
 * A firewall says the included tokens are answering again. Clears the refusals it reported, so the
 * console un-pauses on a working call rather than waiting out `PAUSE_TTL_MS` or the next cron.
 *
 * Like every other report this writes no `state`: a balance we read as empty stays paused whatever
 * a box claims, and the worst a lying firewall can do here is hide a banner from its own customers
 * until the next reading puts it back.
 */
export async function onGatewayRecoveredReport(box: Pick<VmRow, "id">, now: Date = new Date()): Promise<void> {
  const row = await readRow();
  if (!row?.refusalAt) return;
  await upsert({ refusalAt: null, refusalCount: 0, refusalBoxId: null });
  console.log(`[gateway-credit] firewall ${box.id} reports included AI answering again after ${row.refusalCount} refusal(s)`);
  void now;
}

export async function onGatewayNoCreditReport(box: Pick<VmRow, "id">, result: FirewallCommandResultInput, now: Date = new Date()): Promise<void> {
  const seenRaw = (result.data as { seen?: unknown } | undefined)?.seen;
  const seen = typeof seenRaw === "number" && Number.isFinite(seenRaw) && seenRaw > 0 ? Math.min(Math.floor(seenRaw), 10_000) : 1;
  // What a firewall is allowed to write: that it saw this, how often, and which box. **Not
  // `state`.** One organization's box must not be able to put a banner on every other
  // organization's console, and `state` is what the console reads.
  //
  // The count is added in SQL rather than read here and written back: two heartbeats landing
  // together would otherwise each write `what I read + mine` and lose one of them.
  await db
    .insert(gatewayCredit)
    .values({ id: ROW_ID, refusalAt: now, refusalCount: seen, refusalBoxId: box.id, updatedAt: now })
    .onConflictDoUpdate({
      target: gatewayCredit.id,
      set: {
        refusalAt: now,
        refusalCount: sql`${gatewayCredit.refusalCount} + ${seen}`,
        refusalBoxId: box.id,
        updatedAt: now,
      },
    });
  console.warn(`[gateway-credit] firewall ${box.id} reported ${seen} included call(s) refused for lack of credit`);
  // Then go and look, which is the only thing that can change what anybody sees. Read back rather
  // than reusing a snapshot from before the write: a report that arrived while this one was being
  // written has usually already moved `checkedAt`.
  const lastCheck = (await readRow())?.checkedAt?.getTime() ?? 0;
  if (now.getTime() - lastCheck < REPORT_CHECK_MS) return;
  await runCheckGatewayCredit(now).catch((error) => console.error("[gateway-credit] check after a firewall report failed", { error }));
}
