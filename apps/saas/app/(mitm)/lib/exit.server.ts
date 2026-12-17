import "server-only";
import { ORPCError } from "@orpc/server";
import { and, count, desc, eq, inArray, ne } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { egressRule, residentialExit, residentialExitChange, type ResidentialExitChange } from "@/lib/db/schema/mitm";
import { llmCredential } from "@/lib/db/schema/llm";
import { channelConnection } from "@/lib/db/schema/channels";
import { vm, type FirewallCommandResult } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { catalogEntry } from "@/app/(llm)/lib/llm.schema";
import { findOrgMitmBox, queueFirewallCommand } from "./firewall-commands.server";
import { releasePendingRelayToken, settleRelayTokenResult } from "./exit-allowance.server";
import { FIREWALL_COMMAND_STALE_MS } from "./firewall.schema";
import { CONTROLCLAW_EXIT_PRESET_ID, accountHint, controlclawExitUpstream, presetById, templatesUseCountry, templatesUseUsername } from "./exit-presets";
import { countryLabel, normalizeCountry } from "./countries";
import {
  DEFAULT_CAP_BYTES,
  type ExitChangeKind,
  type ExitChangeView,
  type ExitScheme,
  type ExitView,
} from "./exit.schema";

/**
 * The residential exit, control-plane side (apps/saas/docs/features/residential-exit.md).
 *
 * The console collects the provider account and hands it to the org's firewall as one
 * `exit.propose` command with the password in its encrypted half. The firewall stores it, asks
 * for a confirmation code on a channel, and reports back on its heartbeat. **Nothing here ever
 * holds the password** — the row is the provider's name, a hint of the username, and whatever the
 * firewall last said about how the exit is doing.
 */

type ExitRow = typeof residentialExit.$inferSelect;
type VmRow = typeof vm.$inferSelect;

const OPEN_STATUSES = ["queued", "awaiting_code"] as const;

export function canManageExit(role: MemberRole): boolean {
  return hasPermission(role, "manageEgressRules");
}

function requireManage(role: MemberRole): void {
  if (!canManageExit(role)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
}

/** Same wildcard rules the proxy applies (`host_matches` in rust/bins/cc-proxy/src/net/hosts.rs). */
export function domainCovers(pattern: string, host: string): boolean {
  const p = pattern.trim().toLowerCase();
  const h = host.trim().toLowerCase();
  if (!p || !h) return false;
  if (p === "*") return true;
  if (p.startsWith("*.")) {
    const base = p.slice(2);
    return h === base || h.endsWith(`.${base}`);
  }
  return p === h;
}

/**
 * The domains where this organisation's firewall swaps a real secret into a request.
 *
 * A residential rule over one of these is the combination that is never intentional: the flow
 * would be relayed uninspected, so the placeholder would go to the site as-is (the swap cannot
 * happen inside a tunnel the firewall cannot read) and the agent's call would simply fail — or,
 * worse, the rule is broad enough that someone believes their key is still being protected there.
 *
 * Channel hosts are the ones `channels.ts` swaps on; they are named on the firewall and mirrored
 * here, which is a duplication worth having for a guard that only ever refuses.
 */
export async function swapDomainsFor(organizationId: string): Promise<string[]> {
  const [creds, channels] = await Promise.all([
    db.query.llmCredential.findMany({
      where: and(eq(llmCredential.organizationId, organizationId), ne(llmCredential.state, "removed")),
      columns: { provider: true },
    }),
    db.query.channelConnection.findMany({
      where: and(eq(channelConnection.organizationId, organizationId), ne(channelConnection.state, "removed")),
      columns: { type: true },
    }),
  ]);
  const channelHosts: Record<string, string | null> = { telegram: "api.telegram.org", slack: "slack.com", whatsapp: null };
  const domains = [
    ...creds.map((c: { provider: string }) => catalogEntry(c.provider as never).swap.matchDomain),
    ...channels.map((c: { type: string }) => channelHosts[c.type] ?? null),
  ];
  return [...new Set(domains.filter((d): d is string => !!d))];
}

/**
 * Throws when a rule's domain would cover a host whose credential the firewall swaps.
 *
 * Checked when a rule is written, and only then. A residential rule for `api.openai.com` made
 * before any OpenAI key exists stays residential when one is added later, and that call will then
 * go out holding a placeholder and fail. Nothing re-validates rules when a credential arrives.
 * Left as it is deliberately: the cost is a failed call with a clear record, not a leaked secret
 * (a placeholder is not one), and the alternatives — silently demoting somebody's rule when they
 * connect a key, or refusing the key — are both worse surprises than the failure itself. It is in
 * the feature doc's gotchas so nobody has to discover it twice.
 */
export async function assertNoSwapOverlap(organizationId: string, matchDomain: string): Promise<void> {
  const hit = (await swapDomainsFor(organizationId)).find((d) => domainCovers(matchDomain, d));
  if (!hit) return;
  throw new ORPCError("BAD_REQUEST", {
    message:
      `This rule covers ${hit}, where your firewall swaps in one of your keys. ` +
      `A residential rule is relayed without being inspected. The key couldn’t be swapped there, so the call would fail. ` +
      `Narrow the rule, or leave this one on your firewall.`,
  });
}

// ---- reading ----

function checkView(row: ExitRow) {
  if (!row.lastCheckAt) return null;
  return {
    at: row.lastCheckAt.toISOString(),
    ok: row.lastCheckOk === true,
    exitIp: row.observedExitIp,
    exitCountry: row.observedExitCountry,
    error: row.lastCheckError,
  };
}

export async function loadExitView(organizationId: string, role: MemberRole, now: Date = new Date()): Promise<ExitView> {
  const [row, box, rules] = await Promise.all([
    db.query.residentialExit.findFirst({ where: eq(residentialExit.organizationId, organizationId) }),
    findOrgMitmBox(organizationId),
    db
      .select({ c: count() })
      .from(egressRule)
      .where(and(eq(egressRule.organizationId, organizationId), eq(egressRule.exit, "residential"), eq(egressRule.enabled, true))),
  ]);
  const ruleCount = Number(rules[0]?.c ?? 0);
  const canManage = canManageExit(role);
  // Only an exit the firewall has confirmed counts. A row in any other state is a change that
  // was cancelled, expired or failed, and offering Replace/Remove over it — or letting a rule be
  // pointed at it — would be pointing at a credential the firewall does not hold.
  if (!row || row.state !== "active") {
    return {
      configured: false, provider: "", providerName: "", scheme: "http", host: "", port: 0,
      usernameHint: null, sticky: false, country: null, supportsCountry: false,
      state: row?.state ?? "none", lastError: null,
      capBytes: null, check: null, usage: { month: null, bytesIn: 0, bytesOut: 0 },
      ruleCount, canManage, hasFirewall: !!box,
    };
  }
  return {
    configured: true,
    provider: row.provider,
    providerName: presetById(row.provider).name,
    scheme: row.scheme as ExitScheme,
    host: row.host,
    port: row.port,
    usernameHint: row.usernameHint,
    sticky: row.sticky,
    country: row.country,
    // The managed relay always can: if its firewall holds a template from before countries
    // existed, changing the country hands the credential over again with the current one. An
    // exit the customer owns is judged on the template they actually gave us.
    supportsCountry: row.provider === CONTROLCLAW_EXIT_PRESET_ID || templatesUseCountry(row.usernameTemplate, row.passwordTemplate),
    state: row.state,
    lastError: row.lastError,
    capBytes: row.capBytes,
    check: checkView(row),
    usage: { month: row.usageMonth, bytesIn: row.bytesIn, bytesOut: row.bytesOut },
    ruleCount,
    canManage,
    hasFirewall: !!box,
  };
}

function changeView(row: ResidentialExitChange, now: Date): ExitChangeView {
  return {
    id: row.id,
    kind: row.kind as ExitChangeKind,
    summary: row.summary,
    status: row.status as ExitChangeView["status"],
    sentVia: row.sentVia,
    attemptsLeft: row.attemptsLeft,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    // Applied without ever asking for a code: the firewall had nobody to ask.
    tofu: row.status === "applied" && !row.sentVia,
    stuck: row.status === "queued" && now.getTime() - row.createdAt.getTime() > FIREWALL_COMMAND_STALE_MS,
  };
}

/** The change in flight, expiring it first if its code ran out or the firewall never took it. */
export async function getOpenExitChange(organizationId: string, now: Date = new Date(), changeId?: string): Promise<ExitChangeView | null> {
  // With an id: that change whatever its state, so the console can see it settle. Without: the
  // one still in flight, which is what a page load needs.
  const row = changeId
    ? await db.query.residentialExitChange.findFirst({
        where: and(eq(residentialExitChange.id, changeId), eq(residentialExitChange.organizationId, organizationId)),
      })
    : await db.query.residentialExitChange.findFirst({
        where: and(eq(residentialExitChange.organizationId, organizationId), inArray(residentialExitChange.status, [...OPEN_STATUSES])),
        orderBy: [desc(residentialExitChange.createdAt)],
      });
  if (!row) return null;
  const expired =
    (row.status === "awaiting_code" && row.expiresAt && row.expiresAt.getTime() < now.getTime() && "The code expired") ||
    (row.status === "queued" && now.getTime() - row.createdAt.getTime() > FIREWALL_COMMAND_STALE_MS && "Your firewall never picked this up. Try again.");
  if (!expired) return changeView(row, now);
  const [settled] = await db
    .update(residentialExitChange)
    .set({ status: "expired", error: expired })
    .where(and(eq(residentialExitChange.id, row.id), inArray(residentialExitChange.status, [...OPEN_STATUSES])))
    .returning();
  // Expiry is decided here, not on the box, so no command result will ever arrive to settle the
  // included exit's pending token. Without this it sat on `starting` for good.
  if (settled) await releasePendingRelayToken(row.organizationId, row.id);
  return settled ? changeView(settled, now) : changeView({ ...row, status: "expired", error: expired }, now);
}

// ---- changing ----

async function requireFirewall(organizationId: string) {
  const box = await findOrgMitmBox(organizationId);
  if (!box) throw new ORPCError("BAD_REQUEST", { message: "This organization has no firewall yet. Create a secured agent first." });
  return box;
}

async function requireNoOpenChange(organizationId: string, now: Date): Promise<void> {
  const open = await getOpenExitChange(organizationId, now);
  if (open && (open.status === "queued" || open.status === "awaiting_code")) {
    throw new ORPCError("CONFLICT", { message: "Another change to your exit is still waiting. Finish or cancel it first." });
  }
}

export interface ConnectExitInput {
  provider: string;
  scheme: ExitScheme;
  host: string;
  port: number;
  username: string;
  password: string;
  usernameTemplate: string;
  passwordTemplate: string;
  sticky: boolean;
  capBytes?: number | null;
  country?: string | null;
}

type Actor = { userId: string; memberRole: MemberRole };

/**
 * A provisional summary for the dialog. The line the person actually reads is the one the
 * FIREWALL wrote into the code message — a compromised control plane must not be able to describe
 * a change as something other than what it is — and it replaces this one as soon as the heartbeat
 * brings it back.
 */
function provisionalSummary(
  kind: ExitChangeKind,
  providerName: string,
  hint: string | null,
  sticky: boolean,
  country: { changed: boolean; value: string | null },
): string {
  const who = hint ? ` (${hint})` : "";
  if (kind === "add") return `Send some sites out through ${providerName}${who} instead of your firewall`;
  if (kind === "replace") return `Replace the ${providerName} credential${who}`;
  if (kind === "remove") return "Stop sending any traffic out through a residential exit";
  // A settings change can carry the country, sticky, or both. Where the traffic comes out is the
  // bigger of the two, so it leads when it is what changed.
  if (country.changed) {
    return country.value
      ? `Have your residential traffic come out in ${countryLabel(country.value)}`
      : "Stop asking for a particular country on your residential traffic";
  }
  return sticky ? "Give each agent its own residential IP" : "Stop giving each agent its own residential IP";
}

async function queueExitChange(opts: {
  organizationId: string;
  actor: Actor | null;
  boxId: string;
  kind: ExitChangeKind;
  summary: string;
  payload: Record<string, unknown>;
  /** What the exit becomes if this applies. Written to the live row only then. */
  desired?: Record<string, unknown>;
  secret?: Record<string, unknown>;
  now: Date;
}): Promise<{ changeId: string }> {
  const changeId = cuid();
  await db.insert(residentialExitChange).values({
    id: changeId,
    organizationId: opts.organizationId,
    kind: opts.kind,
    summary: opts.summary,
    status: "queued",
    desired: opts.desired ?? null,
    requestedByUserId: opts.actor?.userId ?? null,
    createdAt: opts.now,
  });
  await queueFirewallCommand({
    organizationId: opts.organizationId,
    mitmVmId: opts.boxId,
    action: "exit.propose",
    payload: { ...opts.payload, changeId, kind: opts.kind },
    secret: opts.secret,
    requestedByUserId: opts.actor?.userId ?? null,
    now: opts.now,
  });
  return { changeId };
}

export async function runConnectExit(organizationId: string, actor: Actor, input: ConnectExitInput, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor.memberRole);
  const box = await requireFirewall(organizationId);
  await requireNoOpenChange(organizationId, now);
  const existing = await db.query.residentialExit.findFirst({ where: eq(residentialExit.organizationId, organizationId) });
  const live = !!existing && existing.state === "active";
  const kind: ExitChangeKind = live ? "replace" : "add";
  const preset = presetById(input.provider);
  // The dialog only hides the username field for a provider whose templates never render one, so
  // this is the same rule on the server. Without it a direct call could store an exit that
  // renders `customer--sessid-…`, which the provider refuses with nothing on the card to explain
  // it — the field is optional, not ignored.
  if (!input.username.trim() && templatesUseUsername(input.usernameTemplate, input.passwordTemplate)) {
    throw new ORPCError("BAD_REQUEST", { message: `${preset.name} needs the account name that goes in its username.` });
  }
  // Empty for a provider that has no user name to give (Apify): the card then shows the provider
  // and the country, which is all there is to recognise it by.
  const hint = accountHint(input.username) || null;
  // A first connect gets the default ceiling. Explicitly null means the person removed it.
  const capBytes = input.capBytes === undefined ? (live ? (existing?.capBytes ?? null) : DEFAULT_CAP_BYTES) : input.capBytes;

  // Nothing is written to `residential_exit` here. The live exit must be exactly what the
  // firewall is actually using, and until this change is confirmed the firewall is still using
  // whatever it had — or nothing at all. The desired shape waits on the change row.
  // Normalised here and not only in the schema: everything downstream — the firewall's store, the
  // rendered credential, Apify's username — assumes an uppercase two-letter code, and this is the
  // last place that can still be true of a caller that is not the console.
  const country = input.country === undefined ? (live ? (existing?.country ?? null) : null) : normalizeCountry(input.country);

  const desired = {
    provider: input.provider, scheme: input.scheme, host: input.host, port: input.port,
    usernameTemplate: input.usernameTemplate, passwordTemplate: input.passwordTemplate,
    usernameHint: hint, sticky: input.sticky, capBytes, country,
  };

  return queueExitChange({
    organizationId, actor, boxId: box.id, kind, now, desired,
    summary: provisionalSummary(kind, preset.name, hint, input.sticky, { changed: false, value: country }),
    payload: { ...desired, providerName: preset.name },
    secret: { username: input.username, password: input.password },
  });
}

export async function runUpdateExitSettings(
  organizationId: string,
  actor: Actor,
  input: { sticky?: boolean; capBytes?: number | null; country?: string | null },
  now: Date = new Date(),
): Promise<{ changeId: string }> {
  requireManage(actor.memberRole);
  const box = await requireFirewall(organizationId);
  const row = await db.query.residentialExit.findFirst({ where: eq(residentialExit.organizationId, organizationId) });
  if (!row || row.state !== "active") throw new ORPCError("NOT_FOUND", { message: "No residential exit is set up." });
  await requireNoOpenChange(organizationId, now);
  const sticky = input.sticky ?? row.sticky;
  const preset = presetById(row.provider);
  const country = input.country === undefined ? undefined : normalizeCountry(input.country);
  // A country the credential has nowhere to carry would be a change that applies, reads as
  // applied, and does nothing.
  const upgrade = includedTemplateUpgrade(row);
  if (country && !templatesUseCountry(row.usernameTemplate, row.passwordTemplate) && !upgrade) {
    throw new ORPCError("BAD_REQUEST", {
      message: `${preset.name} takes no country in the credential it was set up with. Add a {country} part to the username template on the Exit card first.`,
    });
  }
  const countryChanged = country !== undefined && country !== (row.country ?? null);
  return queueExitChange({
    organizationId, actor, boxId: box.id, kind: "settings", now,
    desired: {
      sticky,
      ...(input.capBytes === undefined ? {} : { capBytes: input.capBytes }),
      ...(country === undefined ? {} : { country }),
      ...(upgrade ? { templates: upgrade } : {}),
    },
    summary: provisionalSummary("settings", preset.name, row.usernameHint, sticky, {
      changed: countryChanged,
      value: country ?? null,
    }),
    payload: {
      provider: row.provider, providerName: preset.name, sticky,
      // Sent only when it is actually changing: on the firewall an absent cap means "leave it",
      // and so does an absent country.
      ...(input.capBytes === undefined ? {} : { capBytes: input.capBytes }),
      ...(country === undefined ? {} : { country }),
      ...(upgrade ? { templates: upgrade } : {}),
    },
  });
}

/**
 * The templates an **included** exit should be holding, when what it holds is older than they are.
 *
 * ControlClaw owns both ends of that credential, so an exit installed before the relay's username
 * grew a `{country}` part can be taught the new shape in place: the token, the sticky salt and the
 * balance all stay exactly as they were, and nobody has to reconnect anything. Null when the exit
 * is the customer's own account (we do not get to rewrite their provider's credential) or when it
 * is already current.
 *
 * It still travels as an ordinary consent-coded change. A template decides which field the
 * password is rendered into, so it is not something a control plane may move on its own.
 */
function includedTemplateUpgrade(row: ExitRow): { usernameTemplate: string; passwordTemplate: string } | null {
  if (row.provider !== CONTROLCLAW_EXIT_PRESET_ID) return null;
  const current = controlclawExitUpstream();
  if (row.usernameTemplate === current.usernameTemplate && row.passwordTemplate === current.passwordTemplate) return null;
  return { usernameTemplate: current.usernameTemplate, passwordTemplate: current.passwordTemplate };
}

/**
 * Teach an included exit the current credential shape, if it needs it, so a country set on a
 * single RULE works without the person having to touch the Exit card at all.
 *
 * Best effort on purpose: it is a side effect of saving a rule, so a change already in flight, or
 * an org with no firewall, must not turn that save into an error. The next country use tries
 * again, and setting the organisation's own country does it too.
 */
export async function ensureIncludedExitCarriesCountry(organizationId: string, actor: Actor, now: Date = new Date()): Promise<void> {
  const row = await db.query.residentialExit.findFirst({ where: eq(residentialExit.organizationId, organizationId) });
  if (!row || row.state !== "active") return;
  if (templatesUseCountry(row.usernameTemplate, row.passwordTemplate)) return;
  if (!includedTemplateUpgrade(row)) return;
  try {
    await runUpdateExitSettings(organizationId, actor, {}, now);
  } catch {
    // A change already open, or no firewall yet. Nothing here is worth failing a rule edit for.
  }
}

export async function runRemoveExit(organizationId: string, actor: Actor, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor.memberRole);
  const box = await requireFirewall(organizationId);
  const row = await db.query.residentialExit.findFirst({ where: eq(residentialExit.organizationId, organizationId) });
  if (!row || row.state !== "active") throw new ORPCError("NOT_FOUND", { message: "No residential exit is set up." });
  await requireNoOpenChange(organizationId, now);
  return queueExitChange({
    organizationId, actor, boxId: box.id, kind: "remove", now,
    summary: provisionalSummary("remove", presetById(row.provider).name, row.usernameHint, row.sticky, { changed: false, value: row.country }),
    payload: { provider: row.provider, providerName: presetById(row.provider).name },
  });
}

export async function runConfirmExit(organizationId: string, actor: Actor, changeId: string, code: string, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor.memberRole);
  const box = await requireFirewall(organizationId);
  const row = await db.query.residentialExitChange.findFirst({
    where: and(eq(residentialExitChange.id, changeId), eq(residentialExitChange.organizationId, organizationId)),
  });
  if (!row || row.status !== "awaiting_code") throw new ORPCError("NOT_FOUND", { message: "That change isn’t waiting for a code." });
  await queueFirewallCommand({
    organizationId, mitmVmId: box.id, action: "exit.confirm",
    payload: { changeId }, secret: { code }, requestedByUserId: actor.userId, now,
  });
  return { ok: true };
}

export async function runCancelExit(organizationId: string, actor: Actor, changeId: string, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor.memberRole);
  const box = await findOrgMitmBox(organizationId);
  await db
    .update(residentialExitChange)
    .set({ status: "cancelled" })
    .where(and(eq(residentialExitChange.id, changeId), eq(residentialExitChange.organizationId, organizationId), inArray(residentialExitChange.status, [...OPEN_STATUSES])));
  // The firewall never installed the token this change carried; drop it rather than leave the
  // allowance on "starting" waiting for a result that is not coming.
  await releasePendingRelayToken(organizationId, changeId);
  if (box) {
    await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "exit.cancel", payload: { changeId }, requestedByUserId: actor.userId, now });
  }
  return { ok: true };
}

export async function runCheckExitNow(organizationId: string, actor: Actor, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor.memberRole);
  const box = await requireFirewall(organizationId);
  await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "exit.check", payload: {}, requestedByUserId: actor.userId, now });
  return { ok: true };
}

// ---- what comes back ----

/** Settle an `exit.*` command the firewall has reported on. */
export async function onExitCommandResult(box: VmRow, row: { action: string; payload: unknown; result: FirewallCommandResult | null }): Promise<void> {
  const result = row.result;
  if (!result) return;
  const payload = (row.payload ?? {}) as { changeId?: string };
  const changeId = payload.changeId;
  const data = (result.data ?? {}) as Record<string, unknown>;
  const organizationId = box.organizationId;

  if (row.action === "exit.check") {
    // No change row behind it; the heartbeat carries the outcome anyway. Nothing to settle.
    return;
  }
  if (!changeId) return;

  const status = String(result.status ?? "");
  // The included exit rides this same command, and its prepaid balance is keyed on the token the
  // firewall accepted. Settled here because this is the one place that sees every `exit.*` result;
  // it returns on its own for an organization that is not on the included exit. It used to sit in
  // a SECOND `else if (action.startsWith("exit."))` in the results loop, which the first one made
  // unreachable, so the token state never left "starting".
  await settleRelayTokenResult(organizationId, changeId, result.ok === true, status, result.message ?? null);
  if (status === "awaiting_code") {
    await db
      .update(residentialExitChange)
      .set({
        status: "awaiting_code",
        // The firewall's own words replace the console's provisional line.
        summary: typeof data.summary === "string" ? data.summary : undefined,
        sentVia: typeof data.sentVia === "string" ? data.sentVia : null,
        attemptsLeft: typeof data.attemptsLeft === "number" ? data.attemptsLeft : null,
        expiresAt: typeof data.expiresAt === "string" ? new Date(data.expiresAt) : null,
      })
      .where(eq(residentialExitChange.id, changeId));
    return;
  }
  if (status === "applied") {
    const change = await db.query.residentialExitChange.findFirst({ where: eq(residentialExitChange.id, changeId) });
    await db.update(residentialExitChange).set({ status: "applied", error: null }).where(eq(residentialExitChange.id, changeId));
    const desired = (change?.desired ?? {}) as Record<string, unknown>;

    if (change?.kind === "remove") {
      await db.update(residentialExit).set({ state: "removed", lastError: null }).where(eq(residentialExit.organizationId, organizationId));
      // Rules pointing at an exit that is gone would fail closed with no explanation, so they go
      // back to leaving from the firewall. Said out loud in the console before the change is made.
      await db
        .update(egressRule)
        .set({ exit: "firewall" })
        .where(and(eq(egressRule.organizationId, organizationId), eq(egressRule.exit, "residential")));
    } else if (change?.kind === "settings") {
      await db
        .update(residentialExit)
        .set({
          ...(typeof desired.sticky === "boolean" ? { sticky: desired.sticky } : {}),
          ...("capBytes" in desired ? { capBytes: (desired.capBytes as number | null) ?? null } : {}),
          ...("country" in desired ? { country: (desired.country as string | null) ?? null } : {}),
          // A settings change may also have taught the box a newer credential shape.
          ...(desired.templates && typeof desired.templates === "object"
            ? {
                usernameTemplate: String((desired.templates as Record<string, unknown>).usernameTemplate ?? ""),
                passwordTemplate: String((desired.templates as Record<string, unknown>).passwordTemplate ?? ""),
              }
            : {}),
          lastError: null,
        })
        .where(eq(residentialExit.organizationId, organizationId));
    } else {
      // add / replace: NOW the row becomes what was asked for, and the reported fields are wiped
      // with it. A check result or a byte total from the account that was just replaced would be
      // shown against the new one — "reachable, exiting from <the old IP>" for a credential that
      // has never been tried.
      const values = {
        organizationId,
        provider: String(desired.provider ?? ""),
        scheme: String(desired.scheme ?? "http"),
        host: String(desired.host ?? ""),
        port: Number(desired.port ?? 0),
        usernameTemplate: String(desired.usernameTemplate ?? "{username}"),
        passwordTemplate: String(desired.passwordTemplate ?? "{password}"),
        usernameHint: (desired.usernameHint as string | null) ?? null,
        sticky: desired.sticky === true,
        capBytes: (desired.capBytes as number | null) ?? null,
        country: (desired.country as string | null) ?? null,
        state: "active",
        lastError: typeof data.checkError === "string" ? data.checkError : null,
        lastCheckAt: null,
        lastCheckOk: null,
        observedExitIp: null,
        observedExitCountry: null,
        lastCheckError: null,
        usageMonth: null,
        bytesIn: 0,
        bytesOut: 0,
      } as const;
      await db.insert(residentialExit).values(values).onConflictDoUpdate({ target: residentialExit.organizationId, set: { ...values } });
    }
    await emit({
      organizationId,
      type: "egress.exit",
      payload: {
        summary: change?.summary ?? "Residential exit changed",
        kind: change?.kind ?? null,
        exitIp: typeof data.exitIp === "string" ? data.exitIp : null,
      },
    }).catch(() => undefined);
    return;
  }

  await db
    .update(residentialExitChange)
    .set({ status: status === "invalid_code" ? "awaiting_code" : "failed", error: result.message || "The change failed", attemptsLeft: typeof data.attemptsLeft === "number" ? data.attemptsLeft : undefined })
    .where(eq(residentialExitChange.id, changeId));
  if (status !== "invalid_code") {
    // Only a credential change can leave the credential in doubt. A settings or remove change the
    // firewall refused says nothing about the exit itself, and marking it failed would paint a red
    // banner over a working exit that is still carrying traffic perfectly well.
    const change = await db.query.residentialExitChange.findFirst({ where: eq(residentialExitChange.id, changeId), columns: { kind: true } });
    if (change?.kind === "add" || change?.kind === "replace") {
      await db
        .update(residentialExit)
        .set({ state: "failed", lastError: result.message || null })
        .where(and(eq(residentialExit.organizationId, organizationId), eq(residentialExit.state, "active")));
    }
  }
}

/** Mirror what the firewall says about its exit onto the row the console reads. */
export async function residentialFromBeat(
  box: VmRow,
  beat: { residential?: { configured?: boolean; sticky?: boolean; hint?: string | null; cap_bytes?: number | null;
                          country?: string | null;
                          last_check?: { at: number; ok: boolean; exit_ip: string | null; exit_country?: string | null; error: string | null } | null;
                          usage?: { month: string; bytes_in: number; bytes_out: number } } },
): Promise<void> {
  const r = beat.residential;
  if (!r) return; // an agent build older than the feature says nothing; do not wipe what it said
  const row = await db.query.residentialExit.findFirst({ where: eq(residentialExit.organizationId, box.organizationId) });
  if (!row) return; // nothing configured here; the firewall's "not set up" needs no row
  // Beats land every five seconds per org and almost all of them say the same thing. Writing
  // regardless would be a continuous UPDATE (and a continuous `updatedAt` bump) for no change.
  const checkSame =
    !r.last_check ||
    (row.lastCheckAt?.getTime() === r.last_check.at * 1000 &&
      row.lastCheckOk === r.last_check.ok &&
      row.observedExitIp === r.last_check.exit_ip &&
      row.observedExitCountry === (r.last_check.exit_country ?? null) &&
      row.lastCheckError === r.last_check.error);
  const usageSame = !r.usage || (row.usageMonth === r.usage.month && row.bytesIn === r.usage.bytes_in && row.bytesOut === r.usage.bytes_out);
  const stickySame = r.sticky === undefined || row.sticky === r.sticky;
  const capSame = r.cap_bytes === undefined || row.capBytes === r.cap_bytes;
  const countrySame = r.country === undefined || row.country === (r.country ?? null);
  const goneSame = !(r.configured === false && row.state === "active");
  if (checkSame && usageSame && stickySame && capSame && countrySame && goneSame) return;
  await db
    .update(residentialExit)
    .set({
      sticky: r.sticky ?? row.sticky,
      capBytes: r.cap_bytes === undefined ? row.capBytes : r.cap_bytes,
      country: r.country === undefined ? row.country : (r.country ?? null),
      ...(r.last_check
        ? {
            lastCheckAt: new Date(r.last_check.at * 1000),
            lastCheckOk: r.last_check.ok,
            observedExitIp: r.last_check.exit_ip,
            observedExitCountry: r.last_check.exit_country ?? null,
            lastCheckError: r.last_check.error,
          }
        : {}),
      ...(r.usage ? { usageMonth: r.usage.month, bytesIn: r.usage.bytes_in, bytesOut: r.usage.bytes_out } : {}),
      // The firewall is the one that knows whether it holds a credential. A row that says active
      // while the box says it has none is a row left behind by a restore.
      ...(r.configured === false && row.state === "active" ? { state: "removed" as const } : {}),
    })
    .where(eq(residentialExit.organizationId, box.organizationId));
}
