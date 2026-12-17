import "server-only";
import { ORPCError } from "@orpc/server";
import { and, eq, inArray, ne, notInArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { channelConnection } from "@/lib/db/schema/channels";
import { connectorAssignment, connectorConnection } from "@/lib/db/schema/connectors";
import { driveAccount } from "@/lib/db/schema/drive";
import { googleAccount } from "@/lib/db/schema/google";
import { agentLlmBinding, llmCredential } from "@/lib/db/schema/llm";
import { firewallForgotten, residentialExit, type FirewallForgottenItem } from "@/lib/db/schema/mitm";
import type { vm } from "@/lib/db/schema/vm";
import { webhookRegistration } from "@/lib/db/schema/webhooks";
import { webSearchCredential } from "@/lib/db/schema/web-search";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { catalogEntry, isIncluded } from "@/app/(llm)/lib/llm.schema";
import { channelName } from "@/app/(channels)/lib/channels.schema";
import { orphanOrgChannelConnections } from "@/app/(channels)/lib/channels.server";
import { serviceName } from "@/app/(integrations)/lib/connector-catalog";
import { WEB_SEARCH_CATALOG } from "@/app/(web-search)/lib/web-search.schema";
import { findOrgMitmBox } from "./firewall-commands.server";
import { FIREWALL_GONE_ERROR, FIREWALL_LOST_ERROR, FORGOTTEN_HREF, type FirewallForgottenView } from "./firewall-forgotten";

/**
 * What a firewall held, once the firewall is gone (T-109).
 *
 * Every key, token and account an organisation gives ControlClaw lives on its firewall and nowhere
 * else: the database keeps a hint and a state. So when the firewall goes — the last agent deleted
 * with "keep my firewall" unchecked — the rows that said `active` describe secrets nobody has any
 * more, and a new firewall starts empty. Left alone, the console kept showing them as set up, and
 * every agent created afterwards was bound to a key the new firewall refused.
 *
 * Two ways in:
 *
 * - `forgetFirewallHeldSecrets`, from the teardown itself: every such row is marked `removed`, so
 *   the console offers Add again, and one notice lists what the owner has to set up again.
 * - `reconcileLlmInventory`, from every beat: a model provider the database calls active and the
 *   firewall does not hold is marked the same way. It covers a firewall whose store was lost, and
 *   organisations whose firewall went before this existed.
 *
 * The included AI tokens are marked too, but they are not on the notice: the new firewall's first
 * beat sends a new key by itself (`included-ai.server.ts`). Channels are orphaned by their own
 * sweep (`orphanOrgChannelConnections`), which runs first; they are listed here.
 */

type VmRow = typeof vm.$inferSelect;

function channelLabel(type: Parameters<typeof channelName>[0], label: string | null): string {
  return label ? `${channelName(type)} ${label}` : channelName(type);
}

function connectorLabel(service: string, who: string | null): string {
  return who ? `${serviceName(service)} (${who})` : serviceName(service);
}

function googleLabel(account: string | null): string {
  return account ? `Google account ${account}` : "Google account";
}

function driveLabel(account: string | null): string {
  return account ? `Google Drive ${account}` : "Google Drive";
}

function llmName(provider: Parameters<typeof catalogEntry>[0], label: string | null): string {
  const name = catalogEntry(provider).name;
  return label ? `${name} (${label})` : name;
}

/**
 * The firewall is being deleted with the organisation's last agent. Called from
 * `teardownOrgMitmBoxIfIdle` after the server is gone and while the row is still there. Returns
 * what the owner has to set up again.
 */
export async function forgetFirewallHeldSecrets(organizationId: string, now: Date = new Date()): Promise<FirewallForgottenItem[]> {
  const items: FirewallForgottenItem[] = [];

  const creds = await db.query.llmCredential.findMany({
    where: and(eq(llmCredential.organizationId, organizationId), ne(llmCredential.state, "removed")),
    columns: { id: true, provider: true, label: true },
  });
  if (creds.length) {
    const ids = creds.map((c) => c.id);
    await db.update(llmCredential).set({ state: "removed", isDefault: false, lastError: FIREWALL_GONE_ERROR }).where(inArray(llmCredential.id, ids));
    await db.update(agentLlmBinding).set({ state: "removed", role: null }).where(inArray(agentLlmBinding.credentialId, ids));
    for (const c of creds) if (!isIncluded(c.provider)) items.push({ kind: "llm", id: c.id, name: llmName(c.provider, c.label) });
  }

  const search = await db.query.webSearchCredential.findMany({
    where: and(eq(webSearchCredential.organizationId, organizationId), ne(webSearchCredential.state, "removed")),
    columns: { id: true, provider: true },
  });
  if (search.length) {
    await db.update(webSearchCredential).set({ state: "removed", lastError: FIREWALL_GONE_ERROR }).where(inArray(webSearchCredential.id, search.map((s) => s.id)));
    for (const s of search) items.push({ kind: "search", id: s.id, name: `${WEB_SEARCH_CATALOG.find((e) => e.id === s.provider)?.name ?? s.provider} search key` });
  }

  const connectors = await db.query.connectorConnection.findMany({
    where: and(eq(connectorConnection.organizationId, organizationId), ne(connectorConnection.state, "removed")),
    columns: { id: true, service: true, label: true, accountLabel: true },
  });
  if (connectors.length) {
    const ids = connectors.map((c) => c.id);
    await db.update(connectorConnection).set({ state: "removed", lastError: FIREWALL_GONE_ERROR }).where(inArray(connectorConnection.id, ids));
    await db.update(connectorAssignment).set({ state: "removed" }).where(inArray(connectorAssignment.connectionId, ids));
    for (const c of connectors) items.push({ kind: "connector", id: c.id, name: connectorLabel(c.service, c.label ?? c.accountLabel) });
  }

  const google = await db.query.googleAccount.findMany({
    where: and(eq(googleAccount.organizationId, organizationId), ne(googleAccount.state, "removed")),
    columns: { id: true, accountLabel: true },
  });
  if (google.length) {
    await db.update(googleAccount).set({ state: "removed", lastError: FIREWALL_GONE_ERROR }).where(inArray(googleAccount.id, google.map((g) => g.id)));
    for (const g of google) items.push({ kind: "google", id: g.id, name: googleLabel(g.accountLabel) });
  }

  const drive = await db.query.driveAccount.findMany({
    where: and(eq(driveAccount.organizationId, organizationId), ne(driveAccount.state, "removed")),
    columns: { id: true, accountLabel: true },
  });
  if (drive.length) {
    await db.update(driveAccount).set({ state: "removed", lastError: FIREWALL_GONE_ERROR }).where(inArray(driveAccount.id, drive.map((d) => d.id)));
    for (const d of drive) items.push({ kind: "drive", id: d.id, name: driveLabel(d.accountLabel) });
  }

  const exit = await db.query.residentialExit.findFirst({
    where: and(eq(residentialExit.organizationId, organizationId), ne(residentialExit.state, "removed")),
    columns: { organizationId: true, provider: true },
  });
  if (exit) {
    await db.update(residentialExit).set({ state: "removed", lastError: FIREWALL_GONE_ERROR }).where(eq(residentialExit.organizationId, organizationId));
    items.push({ kind: "exit", id: organizationId, name: `Residential exit (${exit.provider})` });
  }

  // Channels have their own sweep and their own "Its firewall is gone" state. Only the ones this
  // teardown orphans are listed: one orphaned weeks ago was already told about.
  const channels = await db.query.channelConnection.findMany({
    where: and(eq(channelConnection.organizationId, organizationId), notInArray(channelConnection.state, ["removed", "orphaned"])),
    columns: { id: true, type: true, label: true },
  });
  await orphanOrgChannelConnections(organizationId).catch((error) => console.error("[channels] orphan sweep failed", { organizationId, error }));
  for (const c of channels) items.push({ kind: "channel", id: c.id, name: channelLabel(c.type, c.label) });

  // A registration keeps its row and URL; what it lost is the secret the firewall checks deliveries
  // with. The new firewall reports it not ready on its first beat as well; this says so meanwhile.
  const hooks = await db.query.webhookRegistration.findMany({
    where: and(eq(webhookRegistration.organizationId, organizationId), eq(webhookRegistration.readiness, "ready")),
    columns: { id: true, name: true },
  });
  if (hooks.length) {
    await db.update(webhookRegistration).set({ readiness: "needs_setup" }).where(inArray(webhookRegistration.id, hooks.map((h) => h.id)));
    for (const h of hooks) items.push({ kind: "webhook", id: h.id, name: `Webhook ${h.name}` });
  }

  await remember(organizationId, items, now);
  if (items.length) {
    await emit({ type: "firewall.secrets_forgotten", organizationId, payload: { count: items.length, summary: items.map((i) => i.name).join(", ") } });
  }
  return items;
}

/** Add to the organisation's notice, and show it again if it was dismissed. */
async function remember(organizationId: string, items: FirewallForgottenItem[], now: Date): Promise<void> {
  if (!items.length) return;
  const existing = await db.query.firewallForgotten.findFirst({ where: eq(firewallForgotten.organizationId, organizationId) });
  // A dismissed notice is history: a new teardown starts a new list.
  const kept = existing && !existing.dismissedAt ? existing.items : [];
  const seen = new Set(kept.map((i) => `${i.kind}:${i.id}`));
  const merged = [...kept, ...items.filter((i) => !seen.has(`${i.kind}:${i.id}`))];
  await db
    .insert(firewallForgotten)
    .values({ organizationId, items: merged, createdAt: now, dismissedAt: null })
    .onConflictDoUpdate({ target: firewallForgotten.organizationId, set: { items: merged, createdAt: now, dismissedAt: null } });
}

/**
 * Every beat: model providers the database calls active that this firewall does not hold. The
 * firewall's `inventory.credentials` is what it holds; an ABSENT list is a box that cannot vouch
 * for it (too old, too long, a store it could not read) and is ignored, as everywhere else.
 *
 * Only `active` rows: `pending` is on its way and `failed` was never taken, so neither is missing
 * for the reason this looks for. Nothing while a model provider change is in flight, since the
 * firewall is in the middle of writing the store this compares against.
 */
export async function reconcileLlmInventory(box: VmRow, held: Array<{ id: string }> | undefined, openChange: () => Promise<boolean>, now: Date = new Date()): Promise<number> {
  if (!held) return 0;
  const current = await findOrgMitmBox(box.organizationId);
  if (current?.id !== box.id || box.status !== "running") return 0;
  const has = new Set(held.map((c) => c.id));
  const active = await db.query.llmCredential.findMany({
    where: and(eq(llmCredential.organizationId, box.organizationId), eq(llmCredential.state, "active")),
    columns: { id: true, provider: true, label: true },
  });
  const gone = active.filter((c) => !has.has(c.id));
  if (!gone.length || (await openChange())) return 0;
  const ids = gone.map((c) => c.id);
  await db.update(llmCredential).set({ state: "removed", isDefault: false, lastError: FIREWALL_LOST_ERROR }).where(inArray(llmCredential.id, ids));
  await db.update(agentLlmBinding).set({ state: "removed", role: null }).where(inArray(agentLlmBinding.credentialId, ids));
  const items = gone.filter((c) => !isIncluded(c.provider)).map((c) => ({ kind: "llm" as const, id: c.id, name: llmName(c.provider, c.label) }));
  await remember(box.organizationId, items, now);
  if (items.length) {
    await emit({ type: "firewall.secrets_forgotten", organizationId: box.organizationId, payload: { count: items.length, summary: items.map((i) => i.name).join(", ") } });
  }
  return gone.length;
}

/**
 * Whether a listed item has been set up again (then the notice stops naming it). Model keys, the
 * search key, the exit and webhooks come back on the same row. Channels, app connections, Google
 * and Drive are added back as NEW rows, so for those a live row of the same name counts too.
 */
async function stillMissing(organizationId: string, items: FirewallForgottenItem[]): Promise<FirewallForgottenItem[]> {
  const has = (kind: FirewallForgottenItem["kind"]) => items.some((i) => i.kind === kind);
  const ids = (kind: FirewallForgottenItem["kind"]) => items.filter((i) => i.kind === kind).map((i) => i.id);
  const live = new Set<string>();
  const byId = (kind: string, rows: Array<{ id: string }>) => rows.forEach((r) => live.add(`${kind}:${r.id}`));
  const byName = (kind: string, names: string[]) => names.forEach((n) => live.add(`${kind}=${n}`));
  const liveStates = ["active", "pending"] as const;
  const org = (col: Parameters<typeof eq>[0]) => eq(col, organizationId);
  if (has("llm")) byId("llm", await db.query.llmCredential.findMany({ where: and(inArray(llmCredential.id, ids("llm")), inArray(llmCredential.state, [...liveStates])), columns: { id: true } }));
  if (has("search")) byId("search", await db.query.webSearchCredential.findMany({ where: and(inArray(webSearchCredential.id, ids("search")), inArray(webSearchCredential.state, liveStates)), columns: { id: true } }));
  if (has("webhook")) byId("webhook", await db.query.webhookRegistration.findMany({ where: and(inArray(webhookRegistration.id, ids("webhook")), eq(webhookRegistration.readiness, "ready")), columns: { id: true } }));
  if (has("exit")) {
    const row = await db.query.residentialExit.findFirst({ where: and(org(residentialExit.organizationId), inArray(residentialExit.state, liveStates)), columns: { organizationId: true } });
    if (row) live.add(`exit:${organizationId}`);
  }
  if (has("channel")) {
    const rows = await db.query.channelConnection.findMany({ where: and(org(channelConnection.organizationId), inArray(channelConnection.state, liveStates)), columns: { type: true, label: true } });
    byName("channel", rows.map((r) => channelLabel(r.type, r.label)));
  }
  if (has("connector")) {
    const rows = await db.query.connectorConnection.findMany({ where: and(org(connectorConnection.organizationId), inArray(connectorConnection.state, liveStates)), columns: { service: true, label: true, accountLabel: true } });
    byName("connector", rows.map((r) => connectorLabel(r.service, r.label ?? r.accountLabel)));
  }
  if (has("google")) {
    const rows = await db.query.googleAccount.findMany({ where: and(org(googleAccount.organizationId), inArray(googleAccount.state, liveStates)), columns: { accountLabel: true } });
    byName("google", rows.map((r) => googleLabel(r.accountLabel)));
  }
  if (has("drive")) {
    const rows = await db.query.driveAccount.findMany({ where: and(org(driveAccount.organizationId), inArray(driveAccount.state, liveStates)), columns: { accountLabel: true } });
    byName("drive", rows.map((r) => driveLabel(r.accountLabel)));
  }
  return items.filter((i) => !live.has(`${i.kind}:${i.id}`) && !live.has(`${i.kind}=${i.name}`));
}

/** The notice for the console overview: what is still to be set up again, until it is dismissed. */
export async function getFirewallForgotten(organizationId: string): Promise<FirewallForgottenView> {
  const row = await db.query.firewallForgotten.findFirst({ where: eq(firewallForgotten.organizationId, organizationId) });
  if (!row || row.dismissedAt || !row.items.length) return null;
  const missing = await stillMissing(organizationId, row.items);
  if (!missing.length) return null;
  return { items: missing.map((i) => ({ ...i, href: FORGOTTEN_HREF[i.kind] })), since: row.createdAt.toISOString() };
}

export async function runDismissFirewallForgotten(organizationId: string, memberRole: string, now: Date = new Date()): Promise<{ ok: true }> {
  // Whoever can put the firewall's secrets back can say they have read the list.
  if (!hasPermission(memberRole as MemberRole, "manageFirewall")) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  await db.update(firewallForgotten).set({ dismissedAt: now }).where(eq(firewallForgotten.organizationId, organizationId));
  return { ok: true };
}
