import "server-only";
import * as React from "react";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { member, organization, user } from "@/lib/db/schema/auth";
import { agentLlmBinding, gatewayKeyNamespace, llmChange, llmCredential, orgAiQuota, type OrgAiQuotaState } from "@/lib/db/schema/llm";
import { subscription } from "@/lib/db/schema/payments";
import { aiTopupPurchase } from "@/lib/db/schema/ai-usage";
import type { vm } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import { sendEmail } from "@/lib/email";
import { AiUsageTemplate } from "@/lib/emails/ai-usage";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { resolvePlanSlug } from "@/app/(agents)/lib/agent-quota";
import { getOrgLimit } from "@/lib/org-limits.server";
import { findOrgMitmBox } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_GONE_ERROR, FIREWALL_LOST_ERROR } from "@/app/(mitm)/lib/firewall-forgotten";
import { createOrgKey, deleteKey, GatewayAuthError, gatewayKeysConfigured, listKeySpend, modelWeights, setKeyBudget } from "./ai-gateway-keys.server";
import { isKeyInNamespace, keyNameIn, keyNamespaceFor, newInstanceId, sharedDeploymentNamespace } from "./gateway-key-namespace";
import { budgetUsdFor, formatTokens, INCLUDED_MODELS, nextResetAt, TOKENS_PER_USD, tokensForUsd, type ModelWeight } from "./included-ai";
import { planAiOnce, planAiTokens, planOnlyAiTokens } from "./included-ai-plan.server";
import { includedAiPaused } from "./gateway-credit.server";
import { quotaSamples, recordQuotaSample } from "./ai-quota-samples.server";
import { billing } from "@/lib/billing/server";
import { forecast } from "./ai-usage";
import type { IncludedAiView } from "./included-ai.schema";
import { CODE_EXPIRED, hasOpenLlmChange, hasOwnAgentProvider, proposeIncludedCredential, proposeIncludedRemoval, pushAgentMemory } from "./llm.server";
import { emailBaseUrl, orgLink } from "@/lib/org-link";

/**
 * Included AI tokens, control-plane side (docs/features/included-ai-tokens.md).
 *
 * The org's key is created at the gateway with the plan's monthly budget and handed straight to
 * the firewall; only its gateway id stays here. The firewall says on every heartbeat whether it
 * can hold the included tokens and which key it holds, which drives the rest:
 *
 *   no quota row, no own agent provider  → create a key and propose it (new and existing orgs)
 *   the firewall lost the key (rebuilt)  → create a new key, propose it, delete the old one
 *   plan changed                         → new budget on the same key
 *   plan ended                           → key deleted, credential removed from the firewall
 *
 * Memory search by meaning runs on these tokens for every agent whatever model it answers with
 * (docs/features/agent-memory.md), but that does not change who is *offered* a key: an
 * organisation with a provider of its own still turns them on from the console, because
 * provisioning goes through the consent flow and would otherwise send it a code it never asked
 * for. Once a key is live, every one of that organisation's agents gets the embeddings block from
 * the hourly sweep, which sends no code of its own.
 *
 * Spend is read from the gateway by a cron (`sync-ai-quota`), all keys in one call.
 */

// Read from a module of its own so `memory-embeddings.server` can ask too without a cycle; the
// rest of the app keeps importing them from here.
export { planAiTokens, planOnlyAiTokens };

type VmRow = typeof vm.$inferSelect;
type QuotaRow = typeof orgAiQuota.$inferSelect;

/**
 * How long to wait before asking the gateway again after a failed key creation. Exported so the
 * admin panel can say when the next attempt is due (and its repair action can clear the window).
 */
export const INCLUDED_AI_RETRY_MS = 10 * 60_000;
const RETRY_MS = INCLUDED_AI_RETRY_MS;
/** A key in the gateway that this environment does not claim is deleted once it is this old. */
const ORPHAN_AGE_MS = 60 * 60_000;
const ALERT_LEVELS = [100, 80] as const;

/**
 * Every environment's keys live in the same Vercel team, so a key name says which one made it and
 * the orphan sweep only ever touches its own. Without this, a sync run against a dev database
 * would revoke every production organization's key.
 *
 * Production and previews keep the namespace they always had (`production`, `preview`, or
 * `AI_GATEWAY_KEY_NAMESPACE`): each is one database, and a new name would orphan every key they
 * hold. Anything else is one database among many sharing the same `.env`, so it gets this
 * database's id appended (`gateway-key-namespace.ts`).
 */
export async function keyNamespace(): Promise<string> {
  const env = { AI_GATEWAY_KEY_NAMESPACE: process.env.AI_GATEWAY_KEY_NAMESPACE, VERCEL_ENV: process.env.VERCEL_ENV };
  return sharedDeploymentNamespace(env) ?? keyNamespaceFor(env, await databaseInstanceId());
}

let instanceIdCache: Promise<string> | null = null;

/** This database's id, made on first use. The insert is a no-op when another process won. */
function databaseInstanceId(): Promise<string> {
  instanceIdCache ??= (async () => {
    await db.insert(gatewayKeyNamespace).values({ id: "self", instanceId: newInstanceId() }).onConflictDoNothing();
    const row = await db.query.gatewayKeyNamespace.findFirst({ where: eq(gatewayKeyNamespace.id, "self") });
    if (!row) throw new Error("The AI Gateway key namespace row is missing");
    return row.instanceId;
  })().catch((error) => {
    instanceIdCache = null;
    throw new Error("Couldn’t read this database’s AI Gateway key namespace", { cause: error });
  });
  return instanceIdCache;
}

export async function keyNameFor(organizationId: string): Promise<string> {
  return keyNameIn(await keyNamespace(), organizationId);
}

function monthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/**
 * What a row's top-up credit is worth in a new month (docs/features/ai-usage.md#top-ups): the plan's
 * allowance is spent first, so what the last month used above it came out of the top-up. The last
 * month's use is the last 15-minute read of it, so up to 15 minutes of it is not charged.
 */
export function topupAfterMonth(row: Pick<QuotaRow, "topupUsd" | "carriedUsd" | "spentUsd" | "gatewayKeyId">, planUsd: number): number {
  const used = row.carriedUsd + (row.gatewayKeyId ? row.spentUsd : 0);
  return Math.max(0, Math.round((row.topupUsd - Math.max(0, used - planUsd)) * 1e6) / 1e6);
}

/**
 * Rolls a row's top-up into a new month. Arithmetic in SQL, not the value read
 * earlier: a top-up the webhook adds meanwhile (`topup_usd + usd`) must not be written over.
 */
async function rollTopup(organizationId: string, row: Pick<QuotaRow, "carriedUsd" | "spentUsd" | "gatewayKeyId">, planUsd: number, now: Date): Promise<void> {
  const used = row.carriedUsd + (row.gatewayKeyId ? row.spentUsd : 0);
  // The new month is set in the same statement, and only a row still in an old one is rolled: a
  // retry after a failure further on does not take the month's use off twice.
  await db
    .update(orgAiQuota)
    .set({ topupUsd: sql`greatest(0, ${orgAiQuota.topupUsd} - ${Math.max(0, used - planUsd)})`, periodStart: monthStart(now) })
    .where(and(eq(orgAiQuota.organizationId, organizationId), or(isNull(orgAiQuota.periodStart), lt(orgAiQuota.periodStart, monthStart(now)))));
}

/**
 * The budget a key should have: what the allowance (the plan and top-ups) leaves after what earlier
 * keys spent this period (`carriedUsd`). Provisioning, a plan change, a top-up and the usage sync all
 * set it with this, so the key at the gateway and the state the console shows agree (used >=
 * allowance <=> spent >= this).
 */
function keyBudgetUsd(planUsd: number, topupUsd: number, carriedUsd: number): number {
  return budgetUsdFor(Math.round(Math.max(0, planUsd + topupUsd - carriedUsd) * TOKENS_PER_USD));
}

async function upsertQuota(organizationId: string, set: Partial<typeof orgAiQuota.$inferInsert>) {
  await db
    .insert(orgAiQuota)
    .values({ organizationId, ...set })
    .onConflictDoUpdate({ target: orgAiQuota.organizationId, set });
}

/**
 * Create a key and hand it to the firewall. A key the firewall never got is deleted again, so a
 * failed proposal leaves nothing behind at the gateway. Rotating deletes the old key only once
 * the new one is on its way.
 */
async function provision(organizationId: string, now: Date, opts: { firewallHolds?: boolean } = {}): Promise<{ ok: true } | { ok: false; error: string }> {
  const tokens = await planAiTokens(organizationId);
  if (!tokens) {
    await upsertQuota(organizationId, {
      state: "disabled",
      lastError: null,
      attemptedAt: now,
    });
    return { ok: false, error: "Your plan doesn’t include AI tokens." };
  }
  const fullLimitUsd = budgetUsdFor(tokens);
  const previous = await db.query.orgAiQuota.findFirst({
    where: eq(orgAiQuota.organizationId, organizationId),
  });
  // A new key starts from zero at the gateway, so what earlier keys spent this month is carried
  // and taken off the new key's budget. Otherwise deleting the last agent (which tears the
  // firewall down) and creating one again would hand out the whole allowance afresh, repeatedly.
  // A plan whose tokens are given once (Solo) never starts a new period: what was spent stays spent.
  const once = await planAiOnce(organizationId);
  const samePeriod = !!previous?.periodStart && (once || previous.periodStart.getTime() >= monthStart(now).getTime());
  // A row with no key (the month was used up) keeps what it spent in `carriedUsd` alone.
  const carriedUsd = samePeriod && previous ? previous.carriedUsd + (previous.gatewayKeyId ? previous.spentUsd : 0) : 0;
  const topupUsd = !previous ? 0 : samePeriod ? previous.topupUsd : topupAfterMonth(previous, fullLimitUsd);
  if (carriedUsd >= fullLimitUsd + topupUsd) {
    // Nothing left this month: no new key, and the old one stays revoked.
    if (previous && !samePeriod) await rollTopup(organizationId, previous, fullLimitUsd, now);
    if (previous?.gatewayKeyId) await deleteKey(previous.gatewayKeyId).catch(() => undefined);
    await upsertQuota(organizationId, {
      state: "exhausted",
      carriedUsd,
      spentUsd: 0,
      ...(previous && !samePeriod ? { periodStart: monthStart(now), alertedPercent: 0 } : {}),
      gatewayKeyId: null,
      limitUsd: fullLimitUsd,
      attemptedAt: now,
      lastError: null,
    });
    return {
      ok: false,
      error: once
        ? "The included AI tokens are used up. Top up AI credit on AI usage, or add your own provider key."
        : "This month’s included AI tokens are already used up. They reset on the 1st, or top up AI credit on AI usage.",
    };
  }
  const limitUsd = keyBudgetUsd(fullLimitUsd, topupUsd, carriedUsd);
  await upsertQuota(organizationId, { attemptedAt: now });
  let created: { id: string; key: string };
  try {
    created = await createOrgKey(await keyNameFor(organizationId), limitUsd);
  } catch (error) {
    console.error("[included-ai] key creation failed", {
      organizationId,
      error,
    });
    // The person reading this cannot fix our credentials, so both cases say the same thing; the
    // log above is what tells us which it was.
    await upsertQuota(organizationId, {
      state: "failed",
      lastError:
        error instanceof GatewayAuthError ? "ControlClaw can’t reach the AI Gateway right now and is working on it." : "The AI Gateway didn’t create a key. Retrying in a few minutes.",
    });
    return {
      ok: false,
      error: "Couldn’t turn on the included AI tokens. Try again in a few minutes.",
    };
  }
  let credentialId: string;
  try {
    ({ credentialId } = await proposeIncludedCredential(organizationId, created.key, now, opts));
  } catch (error) {
    await deleteKey(created.id).catch((e) =>
      console.error("[included-ai] could not delete an unused key", {
        keyId: created.id,
        error: e,
      }),
    );
    const message = error instanceof ORPCError ? error.message : "The firewall couldn’t take the key.";
    await upsertQuota(organizationId, { state: "failed", lastError: message });
    return { ok: false, error: message };
  }
  // Only on a new month, and in SQL: a top-up paid while the key was being made is kept.
  if (previous && !samePeriod) await rollTopup(organizationId, previous, fullLimitUsd, now);
  await upsertQuota(organizationId, {
    credentialId,
    gatewayKeyId: created.id,
    limitUsd,
    spentUsd: 0,
    carriedUsd,
    state: "active",
    lastError: null,
    alertedPercent: samePeriod ? (previous?.alertedPercent ?? 0) : 0,
    periodStart: monthStart(now),
    syncedAt: now,
  });
  if (previous?.gatewayKeyId && previous.gatewayKeyId !== created.id) {
    await deleteKey(previous.gatewayKeyId).catch((error) =>
      console.error("[included-ai] old key not deleted", {
        keyId: previous.gatewayKeyId,
        error,
      }),
    );
  }
  await emit({
    type: previous?.gatewayKeyId ? "included_ai.rotated" : "included_ai.provisioned",
    organizationId,
    payload: { limitUsd },
  });
  return { ok: true };
}

/** A used-up month with no key: whether a new month or a top-up has made room for one. */
async function roomAgain(organizationId: string, quota: QuotaRow, now: Date): Promise<boolean> {
  // A once-only plan (Solo) gets no new month: only a top-up or a bigger plan makes room.
  const once = await planAiOnce(organizationId);
  if (!once && (!quota.periodStart || quota.periodStart.getTime() < monthStart(now).getTime())) return true;
  const tokens = await planAiTokens(organizationId);
  return !!tokens && quota.carriedUsd < budgetUsdFor(tokens) + quota.topupUsd;
}

/**
 * Every firewall heartbeat. `features` says the firewall can hold the included tokens (older
 * firewalls do not send it and are left alone); `includedAi` is the credential it holds.
 */
export async function onFirewallBeat(box: Pick<VmRow, "organizationId" | "status">, beat: { features?: string[]; included_ai?: string | null }, now: Date = new Date()): Promise<void> {
  if (!beat.features?.includes("included_ai") || !gatewayKeysConfigured()) return;
  // A firewall beats before it has reported ready, and a proposal to a box that is not `running`
  // is refused. Trying anyway cost ten minutes (`RETRY_MS`): the agent behind a rebuilt firewall
  // reported ready inside that window and was bound to a key the new firewall never held.
  if (box.status !== "running") return;
  const organizationId = box.organizationId;
  const quota = await db.query.orgAiQuota.findFirst({
    where: eq(orgAiQuota.organizationId, organizationId),
  });
  if (quota?.state === "disabled") {
    // Back on a plan (a webhook we never saw, or a plan bought while the firewall was down):
    // clear the row so the branches below create a key on the next beat.
    if (await planAiTokens(organizationId)) await upsertQuota(organizationId, { state: "failed", lastError: null, attemptedAt: null });
    return;
  }
  if (quota?.attemptedAt && now.getTime() - quota.attemptedAt.getTime() < RETRY_MS && quota.state === "failed") return;

  if (!quota) {
    // Only organizations with no usable, agent-facing provider of their own get the tokens by
    // themselves; the rest turn them on from the console, where a confirmation code is expected.
    //
    // Search by meaning runs on these tokens for every agent whatever its model
    // (docs/features/agent-memory.md), so it would be tempting to hand every organisation a key.
    // It is not done: provisioning goes through the same `llm.propose` consent flow as a key
    // somebody pastes, so for an organisation that already has an approved sender it would arrive
    // as an out-of-the-blue confirmation code asking about a change nobody requested. An
    // organisation gated out here presses "Turn on included tokens" instead, which sends the code
    // on a click, and the Model page's memory line points at it.
    if ((await hasOwnAgentProvider(organizationId)) || (await hasOpenLlmChange(organizationId, now))) return;
    await provision(organizationId, now);
    return;
  }
  if (!quota.gatewayKeyId) {
    // A row a top-up made before the tokens were ever tried: the same gate as no row at all, so an
    // organization with a key of its own is not sent a code it never asked for.
    if (quota.state === "failed" && !quota.attemptedAt && !quota.credentialId && (await hasOwnAgentProvider(organizationId))) return;
    // A first key that failed: try again (the throttle above spaces the attempts).
    if (quota.state === "failed" && !(await hasOpenLlmChange(organizationId, now))) await provision(organizationId, now);
    // The month was used up, so no key was made. A new month or a top-up makes room again; before
    // top-ups this row waited for nothing and the organization never got a key back.
    else if (quota.state === "exhausted" && (await roomAgain(organizationId, quota, now)) && !(await hasOpenLlmChange(organizationId, now))) {
      if (quota.attemptedAt && now.getTime() - quota.attemptedAt.getTime() < RETRY_MS && quota.periodStart && quota.periodStart >= monthStart(now)) return;
      await provision(organizationId, now, { firewallHolds: beat.included_ai ? undefined : false });
    }
    return;
  }

  // A firewall that does not hold the key gets a new one, as an `add` (T-109): a new firewall
  // after the old one went with the last agent, a rebuilt one, a store that was lost, or a key
  // whose proposal the firewall took and never answered. The row here may say `active` (the
  // firewall lost it), `removed` (the teardown forgot it, or an add that went missing) or `failed`.
  if (beat.included_ai || !quota.credentialId) return;
  if (await hasOpenLlmChange(organizationId, now)) return;
  const cred = await db.query.llmCredential.findFirst({
    where: eq(llmCredential.id, quota.credentialId),
    columns: { state: true, lastError: true },
  });
  // A pending credential with no change open is one whose change is being settled right now.
  if (cred?.state === "pending") return;
  const [last, before] = await db.query.llmChange.findMany({
    where: and(eq(llmChange.organizationId, organizationId), eq(llmChange.provider, "controlclaw_included"), inArray(llmChange.kind, ["add", "replace"])),
    orderBy: [desc(llmChange.createdAt)],
    columns: { status: true, error: true },
    limit: 2,
  });
  // Somebody said no to the code, or nobody answered it: not asked again by itself. "Turn on
  // included tokens" on the card does it, and sends the code on a click.
  if (last?.status === "cancelled" || (last?.status === "expired" && last.error === CODE_EXPIRED)) return;
  // A proposal the firewall took and never answered (it restarted under it) is sent again at once:
  // the ten minutes are there to space out keys, not to make a new agent wait for its model. Once:
  // a firewall that loses two in a row is back on the ten minutes.
  const isLost = (c: typeof last | undefined) => c?.status === "expired" && c.error !== CODE_EXPIRED;
  const lost = isLost(last) && !isLost(before);
  // Forgotten with the firewall that held it (`firewall-forgotten.server.ts`): the new firewall
  // gets its key on its first beat, even when the old one was deleted minutes ago.
  const forgotten = cred?.state === "removed" && (cred.lastError === FIREWALL_GONE_ERROR || cred.lastError === FIREWALL_LOST_ERROR);
  if (!lost && !forgotten && quota.attemptedAt && now.getTime() - quota.attemptedAt.getTime() < RETRY_MS) return;
  await provision(organizationId, now, { firewallHolds: false });
}

/** "Turn on" from the console, for organizations that already had providers. */
export async function runEnableIncludedAi(organizationId: string, memberRole: string, now: Date = new Date()): Promise<{ ok: true }> {
  if (!hasPermission(memberRole as MemberRole, "manageLlm")) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  if (!gatewayKeysConfigured())
    throw new ORPCError("BAD_REQUEST", {
      message: "Included AI tokens aren’t available yet.",
    });
  const quota = await db.query.orgAiQuota.findFirst({
    where: eq(orgAiQuota.organizationId, organizationId),
  });
  const cred = quota?.credentialId
    ? await db.query.llmCredential.findFirst({
        where: eq(llmCredential.id, quota.credentialId),
        columns: { state: true },
      })
    : null;
  if (cred && (cred.state === "active" || cred.state === "pending"))
    throw new ORPCError("CONFLICT", {
      message: "The included AI tokens are already on.",
    });
  const r = await provision(organizationId, now);
  if (!r.ok) throw new ORPCError("BAD_REQUEST", { message: r.error });
  return { ok: true };
}

/**
 * The plan changed (Stripe webhook): the key's budget follows it. A plan that ended takes the
 * key away: deleted at the gateway, then removed from the firewall and the agents.
 */
export async function syncIncludedAiPlan(organizationId: string, now: Date = new Date()): Promise<void> {
  const quota = await db.query.orgAiQuota.findFirst({
    where: eq(orgAiQuota.organizationId, organizationId),
  });
  if (!quota) return;
  const tokens = await planAiTokens(organizationId);
  try {
    if (tokens && !quota.gatewayKeyId && quota.state === "disabled") {
      // Back on a plan: the next heartbeat creates a key (see `onFirewallBeat`).
      await upsertQuota(organizationId, {
        state: "failed",
        lastError: null,
        attemptedAt: null,
      });
      return;
    }
    if (tokens && quota.gatewayKeyId) {
      const fullLimitUsd = budgetUsdFor(tokens);
      // Earlier keys of the month and the top-ups count too.
      const limitUsd = keyBudgetUsd(fullLimitUsd, quota.topupUsd, quota.carriedUsd);
      if (limitUsd !== quota.limitUsd) {
        await setKeyBudget(quota.gatewayKeyId, limitUsd);
        await upsertQuota(organizationId, {
          limitUsd,
          state: quota.carriedUsd + quota.spentUsd >= fullLimitUsd + quota.topupUsd ? "exhausted" : quota.state === "disabled" ? "disabled" : "active",
        });
      }
      return;
    }
    if (!tokens && quota.state !== "disabled") {
      if (quota.gatewayKeyId) await deleteKey(quota.gatewayKeyId);
      await upsertQuota(organizationId, {
        state: "disabled",
        gatewayKeyId: null,
        lastError: null,
      });
      await proposeIncludedRemoval(organizationId, now).catch((error) =>
        console.warn("[included-ai] removal not proposed", {
          organizationId,
          error: (error as Error).message,
        }),
      );
    }
  } catch (error) {
    console.error("[included-ai] plan sync failed", { organizationId, error });
  }
}

async function ownerEmails(organizationId: string): Promise<string[]> {
  const rows = await db
    .select({ email: user.email })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.organizationId, organizationId), eq(member.role, "owner")));
  return rows.map((r) => r.email);
}

async function alert(organizationId: string, percent: number, now: Date, usage: { usedUsd: number; availableUsd: number }): Promise<void> {
  const org = await db.query.organization.findFirst({
    where: eq(organization.id, organizationId),
    columns: { name: true },
  });
  const day = (d: Date) => d.toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
  const once = await planAiOnce(organizationId);
  const resetAt = nextResetAt(now);
  const resetsOn = once ? null : day(resetAt);
  const link = orgLink(emailBaseUrl(), organizationId, "/settings/ai-models");
  // The forecast tells the owner how big a top-up to buy (docs/features/ai-usage.md#emails).
  const f = forecast({ samples: await quotaSamples(organizationId, now), now: now.getTime(), usedUsd: usage.usedUsd, availableUsd: usage.availableUsd, resetAt: resetAt.getTime() });
  const buyLink = (await billing.aiTopupConfigured()) ? orgLink(emailBaseUrl(), organizationId, `/dashboard/ai-usage${f?.topup ? `?topup=${f.topup}` : ""}`) : null;
  // The organization first: one person can own several (docs/email.md).
  const orgName = org?.name ?? "Your organization";
  const subject = percent >= 100 ? `${orgName}: the included AI tokens are used up` : `${orgName}: ${percent}% of the included AI tokens used`;
  await emit({
    type: "included_ai.usage",
    organizationId,
    payload: { percent },
  });
  for (const to of await ownerEmails(organizationId)) {
    await sendEmail(
      to,
      subject,
      React.createElement(AiUsageTemplate, {
        organizationName: org?.name ?? "Your organization",
        percent,
        resetsOn,
        link,
        buyLink,
        forecast: f
          ? {
              monthTokens: formatTokens(f.monthTokens),
              availableTokens: formatTokens(tokensForUsd(usage.availableUsd)),
              basisDays: f.basisDays,
              runsOutOn: f.runsOutAt ? day(new Date(f.runsOutAt)) : null,
              topup: f.topup && buyLink ? `$${f.topup}` : null,
            }
          : null,
      }),
    ).catch((error) =>
      console.error("[included-ai] usage email failed", {
        organizationId,
        error,
      }),
    );
  }
}

/**
 * Read every key's spend from the gateway and settle the rows: state, a new period, the 80% and
 * 100% emails. Keys no organization claims any more are deleted. Called by the Inngest cron.
 */
export async function runSyncIncludedAi(now: Date = new Date()): Promise<{ synced: number; orphans: number; failed: number }> {
  if (!gatewayKeysConfigured()) return { synced: 0, orphans: 0, failed: 0 };
  let spend;
  try {
    spend = await listKeySpend();
  } catch (error) {
    // A refused token is already logged loudly in `call`; nothing here can be settled without the
    // gateway's numbers, so the run ends rather than half-writing rows.
    console.error("[included-ai] usage sync could not read the gateway", { error: (error as Error).message });
    throw error;
  }
  const rows = await db.query.orgAiQuota.findMany({
    where: isNotNull(orgAiQuota.gatewayKeyId),
  });
  const claimed = new Set(rows.map((r) => r.gatewayKeyId!));
  let synced = 0;
  let failed = 0;
  for (const listed of rows) {
    // One organization must never stop the rest of the run, nor the orphan sweep below.
    try {
      // Read again just before it is used: a top-up the webhook added since the list was read is
      // in it, so the key's budget is not set back below what was paid for.
      const row = (await db.query.orgAiQuota.findFirst({ where: eq(orgAiQuota.organizationId, listed.organizationId) })) ?? listed;
      if (!row.gatewayKeyId) continue;
      const s = spend.get(row.gatewayKeyId!);
      if (!s) {
        // The gateway did not list this key: revoked by hand, or a page we did not read.
        console.warn("[included-ai] key not in the gateway's list", { organizationId: row.organizationId, keyId: row.gatewayKeyId });
        continue;
      }
      const once = await planAiOnce(row.organizationId);
      const turnedOver = !row.periodStart || row.periodStart.getTime() < monthStart(now).getTime();
      const newPeriod = turnedOver && !once;
      // A plan whose tokens are given once has no months, but the gateway's budget period does: on
      // the 1st it forgets what the key spent. So what was spent goes into `carriedUsd` and the key's
      // budget shrinks by it; spend read now is the new month's.
      const rolledOver = turnedOver && once;
      const alerted = newPeriod ? 0 : row.alertedPercent;
      const carriedUsd = newPeriod ? 0 : rolledOver ? row.carriedUsd + row.spentUsd : row.carriedUsd;
      const usedUsd = carriedUsd + s.spentUsd;
      const tokens = await planAiTokens(row.organizationId);
      // No live plan: the Stripe webhook takes the key away, this loop does not second-guess it.
      if (!tokens) continue;
      const fullLimitUsd = budgetUsdFor(tokens);
      // A top-up is spent after the plan; what the last month took of it is gone on the 1st.
      const topupUsd = newPeriod ? topupAfterMonth(row, fullLimitUsd) : row.topupUsd;
      const availableUsd = fullLimitUsd + topupUsd;
      const percent = availableUsd > 0 ? Math.floor((usedUsd / availableUsd) * 100) : 0;
      // A row the firewall never took (`failed`) keeps that state: it is what the card explains,
      // and the heartbeat is what clears it once a key is in place.
      const state: OrgAiQuotaState = row.state === "disabled" || row.state === "failed" ? row.state : usedUsd >= availableUsd ? "exhausted" : "active";
      const level = ALERT_LEVELS.find((l) => percent >= l && alerted < l) ?? null;
      // The key's budget always matches the allowance left (`keyBudgetUsd`): a new month (the plan's
      // allowance back, with the top-up that is left), a plan that changed without a webhook, a
      // once-only allowance rolling over, a top-up whose raise did not reach the gateway at payment.
      // A key with nothing left on a once-only plan is deleted, not left at the gateway's minimum budget.
      let gatewayKeyId: string | null = row.gatewayKeyId;
      const limitUsd = keyBudgetUsd(fullLimitUsd, topupUsd, carriedUsd);
      if (once && carriedUsd >= fullLimitUsd + topupUsd && gatewayKeyId) {
        await deleteKey(gatewayKeyId).catch((error) => console.error("[included-ai] used-up key not deleted", { keyId: gatewayKeyId, error }));
        gatewayKeyId = null;
      } else if (gatewayKeyId && Math.abs(limitUsd - row.limitUsd) > 0.004) {
        await setKeyBudget(gatewayKeyId, limitUsd);
      }
      if (newPeriod) await rollTopup(row.organizationId, row, fullLimitUsd, now);
      // A deleted key's spend goes into `carriedUsd`: a row with no key keeps what it spent there alone,
      // so a top-up or a new key later does not leave it out.
      const deleted = !gatewayKeyId && !!row.gatewayKeyId;
      await upsertQuota(row.organizationId, {
        spentUsd: deleted ? 0 : s.spentUsd,
        carriedUsd: deleted ? carriedUsd + s.spentUsd : carriedUsd,
        limitUsd,
        state,
        gatewayKeyId,
        syncedAt: now,
        periodStart: turnedOver ? monthStart(now) : row.periodStart,
        alertedPercent: level ?? alerted,
      });
      await recordQuotaSample(row.organizationId, now, usedUsd, availableUsd);
      if (level && (state === "active" || state === "exhausted")) await alert(row.organizationId, level, now, { usedUsd, availableUsd });
      // Crossing into or out of `active` changes who pays for every agent's memory-search
      // embeddings (docs/features/agent-memory.md), and no credential changed, so nothing else
      // would tell the boxes. Running out takes the block off — left on, embeddings come back 402
      // and OpenClaw reports no recall at all instead of falling back to keyword ranking — and
      // the reset on the 1st puts it back without waiting for the hourly sweep.
      if ((row.state === "active") !== (state === "active")) {
        await pushAgentMemory(row.organizationId).catch((error) => console.error("[included-ai] memory search not settled", { organizationId: row.organizationId, error }));
      }
      synced++;
    } catch (error) {
      failed++;
      console.error("[included-ai] sync failed for one organization", { organizationId: listed.organizationId, error });
    }
  }
  let orphans = 0;
  // Only this environment's own keys: dev, preview and production share one Vercel team, and each
  // holds a different database. Sweeping by "not in my database" alone would revoke live keys.
  // Each dev database has a namespace of its own for the same reason (see `keyNamespace`).
  const namespace = await keyNamespace();
  for (const [id, k] of spend) {
    if (claimed.has(id) || !isKeyInNamespace(k.name, namespace) || !k.createdAt || now.getTime() - k.createdAt < ORPHAN_AGE_MS) continue;
    await deleteKey(id).catch((error) =>
      console.error("[included-ai] orphan key not deleted", {
        keyId: id,
        error,
      }),
    );
    orphans++;
  }
  return { synced, orphans, failed };
}

/**
 * An AI credit top-up was paid for (the Stripe webhook, docs/features/ai-usage.md#top-ups). Idempotent on the
 * Checkout session: a webhook Stripe sends again credits once. The key's budget goes up at once, so
 * agents that ran out answer again without waiting for the 15-minute read; when that call fails the
 * read puts it through. An organization whose month was used up has no key: the next heartbeat
 * makes one.
 */
export async function creditTopup(input: {
  organizationId: string;
  stripeSessionId: string;
  /** Dollars of usage bought: added to the allowance at the included tokens' rate. */
  creditUsd: number;
  amountCents: number;
  currency: string;
  requestedByUserId?: string | null;
  now?: Date;
}): Promise<{ credited: boolean }> {
  const now = input.now ?? new Date();
  const { organizationId } = input;
  const usd = input.creditUsd;
  const credited = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(aiTopupPurchase)
      .values({
        id: cuid(),
        organizationId,
        stripeSessionId: input.stripeSessionId,
        creditUsd: input.creditUsd,
        amountCents: input.amountCents,
        currency: input.currency,
        requestedByUserId: input.requestedByUserId ?? null,
      })
      .onConflictDoNothing({ target: aiTopupPurchase.stripeSessionId })
      .returning({ id: aiTopupPurchase.id });
    if (!row) return false;
    // A top-up bought before the included tokens were ever on waits in the row for the first key.
    await tx
      .insert(orgAiQuota)
      .values({ organizationId, topupUsd: usd, state: "failed" })
      .onConflictDoUpdate({ target: orgAiQuota.organizationId, set: { topupUsd: sql`${orgAiQuota.topupUsd} + ${usd}` } });
    return true;
  });
  if (!credited) return { credited: false };
  await emit({ type: "included_ai.topped_up", organizationId, payload: { creditUsd: input.creditUsd, amountCents: input.amountCents } });
  try {
    await applyTopup(organizationId, now);
  } catch (error) {
    // Paid and recorded: the 15-minute read raises the budget, and the heartbeat makes a key.
    console.error("[included-ai] top-up recorded, the key not raised yet", { organizationId, error });
  }
  return { credited: true };
}

/** Puts a new top-up to work: the key's budget, the state, which emails are still due, a key if there is none. */
async function applyTopup(organizationId: string, now: Date): Promise<void> {
  const [quota, tokens] = await Promise.all([db.query.orgAiQuota.findFirst({ where: eq(orgAiQuota.organizationId, organizationId) }), planAiTokens(organizationId)]);
  if (!quota || !tokens || quota.state === "disabled") return;
  const planUsd = budgetUsdFor(tokens);
  const samePeriod = !!quota.periodStart && ((await planAiOnce(organizationId)) || quota.periodStart.getTime() >= monthStart(now).getTime());
  if (!samePeriod) return; // The next read settles the new month, top-up included.
  const availableUsd = planUsd + quota.topupUsd;
  const usedUsd = quota.carriedUsd + (quota.gatewayKeyId ? quota.spentUsd : 0);
  // The emails already sent stay sent only while they still hold: at 60% of the new total, the
  // 80% email can come again.
  const percent = availableUsd > 0 ? Math.floor((usedUsd / availableUsd) * 100) : 0;
  const alertedPercent = Math.min(quota.alertedPercent, ALERT_LEVELS.find((l) => percent >= l) ?? 0);
  if (!quota.gatewayKeyId) {
    // Used up with no key: the heartbeat (`roomAgain`) makes one, without the retry wait.
    await upsertQuota(organizationId, { attemptedAt: null, alertedPercent });
    return;
  }
  const limitUsd = keyBudgetUsd(planUsd, quota.topupUsd, quota.carriedUsd);
  await setKeyBudget(quota.gatewayKeyId, limitUsd);
  const state: OrgAiQuotaState = quota.state === "exhausted" && usedUsd < availableUsd ? "active" : quota.state;
  await upsertQuota(organizationId, { limitUsd, state, alertedPercent });
  if (quota.state !== state) {
    await pushAgentMemory(organizationId).catch((error) => console.error("[included-ai] memory search not settled", { organizationId, error }));
  }
}

/**
 * What the Model providers page shows. `modelPrices: false` leaves out the models' weights, which
 * can mean a call to the gateway: the console's sidebar reads this on every page and only needs
 * the usage.
 */
export async function runGetIncludedAi(
  organizationId: string,
  memberRole: string,
  now: Date = new Date(),
  { modelPrices = true }: { modelPrices?: boolean } = {},
): Promise<IncludedAiView> {
  const [quota, tokens, weights, box, platformPaused, once] = await Promise.all([
    db.query.orgAiQuota.findFirst({
      where: eq(orgAiQuota.organizationId, organizationId),
    }),
    planAiTokens(organizationId),
    modelPrices ? modelWeights(now.getTime()) : new Map<string, ModelWeight>(),
    findOrgMitmBox(organizationId),
    includedAiPaused(now),
    planAiOnce(organizationId),
  ]);
  const cred = quota?.credentialId
    ? await db.query.llmCredential.findFirst({
        where: eq(llmCredential.id, quota.credentialId),
      })
    : null;
  const on = !!cred && cred.state !== "removed" && cred.state !== "failed";
  const agents = cred
    ? (await db.query.agentLlmBinding.findMany({ where: and(eq(agentLlmBinding.credentialId, cred.id), ne(agentLlmBinding.state, "removed")), columns: { id: true } })).length
    : 0;
  // What the firewall holds decides what a person is told. A quota row left `failed` by an earlier
  // attempt must not make a working organization read "could not be turned on"; the row's own
  // state only shows through when no credential is live.
  const state: IncludedAiView["state"] = !quota
    ? "off"
    : quota.state === "disabled"
      ? "disabled"
      : on
        ? cred!.state === "pending"
          ? "starting"
          : quota.state === "exhausted"
            ? "exhausted"
            : "active"
        : quota.state === "failed"
          ? "failed"
          : "off";
  const available = gatewayKeysConfigured() && !!tokens;
  // The same rule `onFirewallBeat` creates a first key by. Only asked while there is no quota row,
  // which after the first heartbeat there always is.
  const startsAutomatically =
    !quota && available && !(await hasOwnAgentProvider(organizationId)) && !(await hasOpenLlmChange(organizationId, now));
  return {
    available,
    state,
    credentialId: on ? cred!.id : null,
    includedTokens: tokens ?? 0,
    topupTokens: tokensForUsd(currentTopupUsd(quota, tokens ?? 0, now, once)),
    usedTokens: quotaUsedTokens(quota, now, once),
    resetsAt: once ? null : nextResetAt(now).toISOString(),
    syncedAt: quota?.syncedAt?.toISOString() ?? null,
    lastError: state === "failed" ? (quota?.lastError ?? null) : null,
    canEnable: hasPermission(memberRole as MemberRole, "manageLlm") && !!box && gatewayKeysConfigured() && !!tokens && !on,
    agents,
    platformPaused,
    startsAutomatically,
    models: INCLUDED_MODELS.map((m) => ({
      id: m.id,
      name: m.name,
      weight: weights.get(m.id) ?? null,
    })),
  };
}

/** The top-up credit this month has, before the read on the 1st has settled the last month's. */
export function currentTopupUsd(quota: QuotaRow | undefined, planTokens: number, now: Date, once = false): number {
  if (!quota) return 0;
  if (!once && quota.periodStart && quota.periodStart.getTime() < monthStart(now).getTime()) return topupAfterMonth(quota, budgetUsdFor(planTokens));
  return quota.topupUsd;
}

function quotaUsedTokens(quota: QuotaRow | undefined, now: Date, once = false): number {
  if (!quota) return 0;
  // A row not synced since the month turned over still holds last month's spend. A plan whose tokens
  // are given once has no months: what was spent stays spent.
  if (!once && quota.periodStart && quota.periodStart.getTime() < monthStart(now).getTime()) return 0;
  // Keys this organization had earlier in the month count too (a rebuilt firewall gets a new one).
  return tokensForUsd(quota.carriedUsd + quota.spentUsd);
}
