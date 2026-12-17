import "server-only";
import { createHmac, randomBytes } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { exitAllowance, exitCreditPurchase, exitUsageReport } from "@/lib/db/schema/exit";
import { residentialExit, residentialExitChange } from "@/lib/db/schema/mitm";
import { subscription } from "@/lib/db/schema/payments";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { findOrgMitmBox, queueFirewallCommand } from "./firewall-commands.server";
import { controlclawExitUpstream } from "./exit-presets";
import {
  applyUsage,
  BYTES_PER_GB,
  INCLUDED_RESIDENTIAL_BYTES,
  monthStart,
  nextResetAt,
  remainingBytes,
  RESIDENTIAL_USD_PER_GB,
  type AllowanceState,
} from "./exit-allowance";
import { billing } from "@/lib/billing/server";
import type { ExitAllowanceView } from "./exit-allowance.schema";

/**
 * ControlClaw residential (included), control-plane side
 * (docs/features/residential-exit.md).
 *
 * The relay holds ControlClaw's Apify account and no database. Everything it is allowed to do
 * comes from here: a per-org token it can verify offline, and a balance it is told on every
 * metering call. Nothing is ever billed after the fact, so a balance the relay cannot get is a
 * refusal, not a credit line.
 *
 * The token itself never lands in this database. It is minted, handed to the organization's
 * firewall inside an encrypted firewall command, and forgotten; what stays is its id (so the
 * previous one can be refused) and a six-character hint.
 */

/** Usage rows are the whole per-org record the relay leaves behind. They are pruned. */
export const EXIT_USAGE_RETENTION_DAYS = 90;

type AllowanceRow = typeof exitAllowance.$inferSelect;

export function relayConfigured(): boolean {
  return Boolean(process.env.EXIT_RELAY_TOKEN_SECRET);
}

function tokenSecret(): string {
  const secret = process.env.EXIT_RELAY_TOKEN_SECRET;
  if (!secret) throw new ORPCError("BAD_REQUEST", { message: "The ControlClaw residential exit isn’t available here." });
  return secret;
}

/**
 * Mint a relay token. The same construction the relay verifies
 * (`packages/exit-relay/src/tokens.ts`): `ccx1.<payload>.<hmac>`, and nothing else is needed to
 * check it, so the relay serves traffic through a control-plane outage it already has a balance
 * for.
 */
function mint(organizationId: string, now: Date): { token: string; tokenId: string } {
  const tokenId = randomBytes(9).toString("base64url");
  const payload = { o: organizationId, i: tokenId, t: Math.floor(now.getTime() / 1000) };
  const body = `ccx1.${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
  const mac = createHmac("sha256", tokenSecret()).update(body).digest("base64url");
  return { token: `${body}.${mac}`, tokenId };
}

/** The plan's monthly allowance. An organization with no live subscription gets none. */
export async function planExitBytes(organizationId: string): Promise<number> {
  return (await planExitBytesFor([organizationId])).get(organizationId) ?? 0;
}

/**
 * The same figure for many organizations in one query. The metering route answers a whole relay's
 * flush, which can name hundreds of them, and it is the only thing standing between those
 * organizations and a refusal — so it must not be a round trip each.
 */
export async function planExitBytesFor(organizationIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (organizationIds.length === 0) return out;
  const rows = await db
    .select({ organizationId: subscription.referenceId })
    .from(subscription)
    .where(and(inArray(subscription.referenceId, organizationIds), ne(subscription.status, "canceled")));
  for (const organizationId of organizationIds) out.set(organizationId, 0);
  for (const row of rows) out.set(row.organizationId, INCLUDED_RESIDENTIAL_BYTES);
  return out;
}

/**
 * The organization's row, created on first sight and rolled over when the month turns.
 *
 * `usedBytes` resets; `purchasedBytes` does not, because it was paid for and a calendar has no
 * business taking it away.
 */
export async function ensureAllowance(organizationId: string, now: Date = new Date()): Promise<AllowanceRow> {
  const included = await planExitBytes(organizationId);
  const period = monthStart(now);
  const existing = await db.query.exitAllowance.findFirst({ where: eq(exitAllowance.organizationId, organizationId) });
  if (!existing) {
    const [row] = await db
      .insert(exitAllowance)
      .values({ organizationId, includedBytes: included, periodStart: period })
      .onConflictDoNothing()
      .returning();
    return row ?? (await db.query.exitAllowance.findFirst({ where: eq(exitAllowance.organizationId, organizationId) }))!;
  }
  if (existing.periodStart.getTime() < period.getTime() || existing.includedBytes !== included) {
    const rolled = existing.periodStart.getTime() < period.getTime();
    const [row] = await db
      .update(exitAllowance)
      .set({
        includedBytes: included,
        ...(rolled ? { usedBytes: 0, periodStart: period, alertedPercent: 0 } : {}),
      })
      .where(eq(exitAllowance.organizationId, organizationId))
      .returning();
    return row;
  }
  return existing;
}

function stateOf(row: AllowanceRow): AllowanceState {
  return { includedBytes: row.includedBytes, usedBytes: row.usedBytes, purchasedBytes: row.purchasedBytes };
}

// ------------------------------------------------------------------ the view

export async function loadExitAllowanceView(organizationId: string, memberRole: MemberRole | string, now: Date = new Date()): Promise<ExitAllowanceView> {
  const canManage = hasPermission(memberRole as MemberRole, "manageEgressRules");
  if (!relayConfigured()) {
    return {
      available: false,
      tokenState: "off",
      tokenHint: null,
      includedBytes: 0,
      usedBytes: 0,
      purchasedBytes: 0,
      remainingBytes: 0,
      resetsAt: nextResetAt(now).toISOString(),
      lastReportAt: null,
      lastError: null,
      usdPerGigabyte: RESIDENTIAL_USD_PER_GB,
      canBuy: false,
      canManage,
    };
  }
  const row = await ensureAllowance(organizationId, now);
  return {
    available: true,
    tokenState: row.tokenState,
    // While a change is on its way it is the pending one the customer would recognise.
    tokenHint: row.tokenState === "starting" ? (row.pendingTokenHint ?? row.tokenHint) : row.tokenHint,
    includedBytes: row.includedBytes,
    usedBytes: row.usedBytes,
    purchasedBytes: row.purchasedBytes,
    remainingBytes: remainingBytes(stateOf(row)),
    resetsAt: nextResetAt(now).toISOString(),
    lastReportAt: row.lastReportAt?.toISOString() ?? null,
    lastError: row.lastError,
    usdPerGigabyte: RESIDENTIAL_USD_PER_GB,
    // Not just the permission: with no Stripe price configured the button would only ever open an
    // error, and env.example says the feature degrades to the included gigabyte instead.
    canBuy: hasPermission(memberRole as MemberRole, "manageBilling") && (await billing.exitCreditConfigured()),
    canManage,
  };
}

// ------------------------------------------------------------ the relay token

/**
 * Put the ControlClaw relay on the organization's firewall.
 *
 * This is the firewall's ordinary `exit.propose` — the same command a customer's own proxy
 * account rides (`rust/bins/mitm-agent/src/core/exit.rs`) — with ControlClaw as the provider and a
 * freshly minted token as the password. So the box needs no code for this, the change is
 * confirmed with the firewall's own code on a connected channel like any other exit change, and
 * the token lands in `exit.enc` and nowhere else.
 *
 * The username template comes from the preset (`controlclawExitUpstream`) and carries both of the
 * relay's options — `controlclaw[,country-{country}][,session-{session}]`. The firewall drops a
 * `[...]` part whose placeholder has no value, so one template serves every combination, and the
 * relay reads whatever is there and ignores the rest.
 *
 * Handing the credential over again is also how an exit set up before a template changed catches
 * up: the firewall holds the template in its own store, so the only way to move it is another
 * `exit.propose` — which is what this is.
 */
/**
 * The line the dialog shows until the firewall's own wording comes back on the heartbeat. Same
 * shape as `exit.server.ts:provisionalSummary`, which a compromised control plane must not be
 * able to talk past: what a person actually reads before typing the code is written on the box.
 */
function provisionalSummary(kind: "add" | "replace", providerName: string): string {
  return kind === "add"
    ? `Send some sites out through ${providerName} instead of your firewall`
    : `Replace the ${providerName} credential`;
}

export async function proposeControlClawExit(
  organizationId: string,
  options: { kind?: "add" | "replace"; sticky?: boolean; capBytes?: number | null; country?: string | null; requestedByUserId?: string | null } = {},
  now: Date = new Date(),
): Promise<{ commandId: string; changeId: string; tokenHint: string }> {
  const box = await findOrgMitmBox(organizationId);
  if (!box) throw new ORPCError("BAD_REQUEST", { message: "This organization has no firewall yet." });
  const row = await ensureAllowance(organizationId, now);
  const { token, tokenId } = mint(organizationId, now);
  const hint = tokenId.slice(-6);
  const upstream = controlclawExitUpstream();
  const changeId = cuid();
  // Before the command is queued, not after: the box can take a command and report on it within
  // one heartbeat, and a result that lands before this write would find a row that is not
  // `starting` and leave the console saying "on its way" for good.
  //
  // `tokenId` is left alone. The new one is only pending: an exit change can sit on a
  // confirmation code for ten minutes and may never be confirmed, and retiring the working token
  // at this point would kill a live exit for a change that never happened.
  await db
    .update(exitAllowance)
    .set({ pendingTokenId: tokenId, pendingTokenHint: hint, pendingChangeId: changeId, tokenState: "starting", lastError: null })
    .where(eq(exitAllowance.organizationId, organizationId));
  const kind = options.kind ?? (row.tokenId ? "replace" : "add");
  const sticky = options.sticky ?? true;
  const existing = await db.query.residentialExit.findFirst({ where: eq(residentialExit.organizationId, organizationId) });
  // A country of its own, or whatever this exit was already coming out in. Only a change that
  // SAYS something moves it; handing over a fresh credential must not silently relocate an
  // organization's traffic.
  const country = options.country === undefined ? (existing?.country ?? null) : options.country;
  const desired = {
    ...upstream,
    usernameHint: `ControlClaw · ${hint}`,
    sticky,
    capBytes: options.capBytes === undefined ? (existing?.capBytes ?? null) : options.capBytes,
    country,
  };
  // The change row the customer-account path writes in `queueExitChange`, and the reason the
  // included exit could not be turned on at all: the firewall sends a confirmation code keyed on
  // `changeId`, and with no row to find, `runConfirmExit` answered "that change is not waiting for
  // a code" and `getOpenExitChange` returned null, so the console had nowhere to type it. The same
  // row is also what `onExitCommandResult` reads `desired` from on apply; without it the exit was
  // written with no provider, no host and no port.
  await db.insert(residentialExitChange).values({
    id: changeId,
    organizationId,
    kind,
    summary: provisionalSummary(kind, upstream.providerName),
    status: "queued",
    desired,
    requestedByUserId: options.requestedByUserId ?? null,
    createdAt: now,
  });
  const { id: commandId } = await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "exit.propose",
    payload: { changeId, kind, ...desired },
    // The username stays empty on purpose; the template puts the session there when sticky is on.
    secret: { password: token },
    requestedByUserId: options.requestedByUserId ?? null,
    now,
  });
  await emit({ type: row.tokenId ? "exit_relay.rotated" : "exit_relay.issued", organizationId, payload: { tokenHint: hint } });
  return { commandId, changeId, tokenHint: hint };
}

/** Take the exit off the firewall. Rules using it fail closed; they never fall back. */
export async function removeControlClawExit(organizationId: string, now: Date = new Date()): Promise<void> {
  const row = await db.query.exitAllowance.findFirst({ where: eq(exitAllowance.organizationId, organizationId) });
  if (!row?.tokenId) return;
  const box = await findOrgMitmBox(organizationId);
  if (box) {
    await queueFirewallCommand({
      organizationId,
      mitmVmId: box.id,
      action: "exit.propose",
      payload: { changeId: cuid(), kind: "remove", provider: "controlclaw", providerName: "ControlClaw residential (included)" },
      now,
    });
  }
  await db
    .update(exitAllowance)
    .set({ tokenId: null, tokenHint: null, pendingTokenId: null, pendingTokenHint: null, tokenState: "removed", revokedTokenId: row.tokenId })
    .where(eq(exitAllowance.organizationId, organizationId));
  await emit({ type: "exit_relay.revoked", organizationId, payload: {} });
}

/**
 * Settle an `exit.*` result that carried a ControlClaw token.
 *
 * A token the firewall refused is not live, so the row says so rather than showing the customer a
 * balance they cannot spend. `awaiting_code` is not a failure: the change is sitting on a
 * confirmation code, which is the ordinary path.
 *
 * PR 3 of docs/plans/residential-exit.md owns the `exit.*` branch of the results loop and its own
 * `residential_exit` row; when it lands it should call this from there rather than the narrow
 * hook in `firewall.rpc.ts`.
 */
export async function settleRelayTokenResult(
  organizationId: string,
  changeId: string | null,
  ok: boolean,
  status: string,
  message: string | null,
): Promise<void> {
  const row = await db.query.exitAllowance.findFirst({ where: eq(exitAllowance.organizationId, organizationId) });
  if (!row || row.tokenState !== "starting" || !row.pendingTokenId) return;
  // Only the change that minted this pending token may settle it. Every `exit.*` result used to,
  // which crossed the wires badly: a `cancelled` result is `ok`, so it promoted a token the
  // firewall had just discarded, and a result belonging to some other change could retire one
  // that was still in flight.
  if (!changeId || row.pendingChangeId !== changeId) return;
  // Not terminal. `awaiting_code` is the change sitting on a code, and `invalid_code` is a wrong
  // one — the firewall is still holding the proposal and the right code can still apply it.
  // Treating `invalid_code` as a failure retired the pending token mid-change, and the right code
  // then found a row that was no longer `starting` and promoted nothing.
  if (status === "awaiting_code" || status === "invalid_code") return;
  if (status === "cancelled" || status === "expired") {
    await releasePendingRelayToken(organizationId, changeId);
    return;
  }
  if (!ok || status !== "applied") {
    // The firewall still holds whatever it held before, so that stays live and nothing is
    // revoked. Retiring the old token here would leave the organization with one token the relay
    // refuses and another the firewall never took.
    await db
      .update(exitAllowance)
      .set({
        pendingTokenId: null,
        pendingTokenHint: null,
        pendingChangeId: null,
        tokenState: "failed",
        lastError: message || "The firewall couldn’t take the exit credential.",
      })
      .where(eq(exitAllowance.organizationId, organizationId));
    return;
  }
  await db
    .update(exitAllowance)
    .set({
      tokenId: row.pendingTokenId,
      tokenHint: row.pendingTokenHint,
      pendingTokenId: null,
      pendingTokenHint: null,
      pendingChangeId: null,
      // Only now: the firewall has the new one, so the one it replaced can be refused.
      revokedTokenId: row.tokenId,
      tokenState: "active",
      lastError: null,
    })
    .where(eq(exitAllowance.organizationId, organizationId));
}

/**
 * A change that will never apply: cancelled by the person, or expired before the code arrived.
 *
 * The firewall never installed the token, so the row goes back to exactly what it was — the
 * previous token stays live if there was one, and nothing is revoked. Marking this `failed` would
 * paint an error over an exit that is still carrying traffic perfectly well.
 */
export async function releasePendingRelayToken(organizationId: string, changeId: string): Promise<void> {
  const row = await db.query.exitAllowance.findFirst({ where: eq(exitAllowance.organizationId, organizationId) });
  if (!row || row.pendingChangeId !== changeId) return;
  await db
    .update(exitAllowance)
    .set({
      pendingTokenId: null,
      pendingTokenHint: null,
      pendingChangeId: null,
      tokenState: row.tokenId ? "active" : "off",
      lastError: null,
    })
    .where(eq(exitAllowance.organizationId, organizationId));
}

// -------------------------------------------------------------- the metering

export type UsageReportInput = { key: string; organizationId: string; tokenId: string; bytes: number; to: string };

export type BalanceReply = { organizationId: string; remainingBytes: number; revokedTokenIds: string[] };

/**
 * Apply a relay's batch and answer with every organization's balance.
 *
 * Idempotent on `key`, and atomic with it: the report row and the allowance move in one
 * transaction, so a crash between them cannot burn a key without charging for it. The allowance
 * is written with SQL expressions under a row lock rather than read-modify-write, because several
 * relays report for the same organization and a lost update is bytes served and never charged.
 *
 * One report failing does not fail the batch. An organization that has been deleted while its
 * token was still live on a firewall would otherwise raise a foreign-key error on every retry and
 * wedge metering for every other organization in the same call, for good.
 */
export async function applyUsageBatch(relay: string, reports: UsageReportInput[], refresh: string[], now: Date = new Date()): Promise<BalanceReply[]> {
  const organizationIds = [...new Set<string>([...reports.map((r) => r.organizationId), ...refresh])];
  for (const report of reports) {
    if (report.bytes <= 0) continue;
    try {
      await applyOneReport(relay, report, now);
    } catch (error) {
      console.error("[exit-relay] a usage report could not be applied", { relay, organizationId: report.organizationId, error });
    }
  }

  // One read for the whole batch. A flush can name hundreds of organizations and this route is
  // the only thing standing between them and a refusal, so it must not be hundreds of round trips.
  const period = monthStart(now);
  const [existing, planBytes] = await Promise.all([
    organizationIds.length ? db.select().from(exitAllowance).where(inArray(exitAllowance.organizationId, organizationIds)) : Promise.resolve([]),
    planExitBytesFor(organizationIds),
  ]);
  const byOrg = new Map(existing.map((row) => [row.organizationId, row]));

  const balances: BalanceReply[] = [];
  for (const organizationId of organizationIds) {
    try {
      const cached = byOrg.get(organizationId);
      // Only a row that is missing, out of period, or on the wrong plan figure needs the write
      // `ensureAllowance` does. Everything else is served from the one read above.
      const current = !!cached && cached.periodStart.getTime() >= period.getTime() && cached.includedBytes === (planBytes.get(organizationId) ?? 0);
      const row = current ? cached! : await ensureAllowance(organizationId, now);
      balances.push({
        organizationId,
        remainingBytes: row.tokenState === "removed" ? 0 : remainingBytes(stateOf(row)),
        revokedTokenIds: row.revokedTokenId ? [row.revokedTokenId] : [],
      });
    } catch (error) {
      // Left out of the reply on purpose. A relay that is told nothing about an organization
      // treats it as unknown, which means refuse: the right answer for one that no longer exists.
      console.error("[exit-relay] no balance for an organization a relay asked about", { organizationId, error });
    }
  }
  return balances;
}

/** The hour a report falls in, or this hour when the relay sent something unreadable. */
function reportHour(to: string, now: Date): Date {
  const parsed = new Date(to);
  const at = Number.isFinite(parsed.getTime()) ? parsed : now;
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), at.getUTCHours()));
}

async function applyOneReport(relay: string, report: UsageReportInput, now: Date): Promise<void> {
  await ensureAllowance(report.organizationId, now);
  await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(exitUsageReport)
      .values({ id: report.key, organizationId: report.organizationId, relay, bytes: report.bytes, hour: reportHour(report.to, now) })
      .onConflictDoNothing()
      .returning({ id: exitUsageReport.id });
    if (inserted.length === 0) return; // already applied; the relay is retrying
    const [row] = await tx
      .select()
      .from(exitAllowance)
      .where(eq(exitAllowance.organizationId, report.organizationId))
      .for("update");
    if (!row) return;
    const next = applyUsage(stateOf(row), report.bytes);
    await tx
      .update(exitAllowance)
      .set({ usedBytes: next.usedBytes, purchasedBytes: next.purchasedBytes, lastReportAt: now })
      .where(eq(exitAllowance.organizationId, report.organizationId));
  });
}

/** Drop usage rows past the retention window. Called by the same cron that syncs AI quota. */
export async function pruneUsageReports(now: Date = new Date()): Promise<number> {
  const before = new Date(now.getTime() - EXIT_USAGE_RETENTION_DAYS * 24 * 60 * 60_000);
  const rows = await db.delete(exitUsageReport).where(lt(exitUsageReport.hour, before)).returning({ id: exitUsageReport.id });
  return rows.length;
}

// ---------------------------------------------------------------- the credit

/** Add paid-for bytes. Idempotent on the Stripe session: a webhook replay credits nothing twice. */
export async function creditPurchase(input: {
  organizationId: string;
  stripeSessionId: string;
  gigabytes: number;
  amountCents: number;
  currency: string;
  requestedByUserId?: string | null;
  now?: Date;
}): Promise<{ credited: boolean }> {
  const now = input.now ?? new Date();
  const bytes = input.gigabytes * BYTES_PER_GB;
  const [row] = await db
    .insert(exitCreditPurchase)
    .values({
      id: cuid(),
      organizationId: input.organizationId,
      stripeSessionId: input.stripeSessionId,
      gigabytes: input.gigabytes,
      bytes,
      amountCents: input.amountCents,
      currency: input.currency,
      state: "paid",
      requestedByUserId: input.requestedByUserId ?? null,
      creditedAt: now,
    })
    .onConflictDoNothing({ target: exitCreditPurchase.stripeSessionId })
    .returning({ id: exitCreditPurchase.id });
  if (!row) return { credited: false };
  await ensureAllowance(input.organizationId, now);
  await db
    .update(exitAllowance)
    .set({ purchasedBytes: sql`${exitAllowance.purchasedBytes} + ${bytes}` })
    .where(eq(exitAllowance.organizationId, input.organizationId));
  await emit({ type: "exit_relay.credit_purchased", organizationId: input.organizationId, payload: { gigabytes: input.gigabytes, amountCents: input.amountCents } });
  return { credited: true };
}

/** The organization's recent packs, for the billing page and the admin panel. */
export async function listCreditPurchases(organizationId: string, limit = 12) {
  return db.query.exitCreditPurchase.findMany({
    where: and(eq(exitCreditPurchase.organizationId, organizationId), inArray(exitCreditPurchase.state, ["paid"])),
    orderBy: [desc(exitCreditPurchase.createdAt)],
    limit,
  });
}
