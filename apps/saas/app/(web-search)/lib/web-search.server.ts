import "server-only";
import { randomBytes } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { webSearchAgentState, webSearchChange, webSearchCredential, type WebSearchChangeKind, type WebSearchChangeStatus, type WebSearchProvider } from "@/lib/db/schema/web-search";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { findOrgMitmBox, listOpenCommands, queueFirewallCommand, staleCommandMessage, type FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_REACHABLE_MS } from "@/app/(mitm)/lib/firewall.schema";
import {
  DEFAULT_SEARCH_PROVIDER,
  WEB_SEARCH_CATALOG,
  WEB_SEARCH_CHANGE_STUCK_MS,
  summarizeWebSearchChange,
  webSearchEntry,
  type AddWebSearchKeyInput,
  type WebSearchChangeView,
  type WebSearchCredentialView,
  type WebSearchView,
} from "./web-search.schema";

/**
 * The organization's web search key, control-plane side (docs/features/web-search.md).
 *
 * The same shape as the model providers: the console collects a key and hands it to the org's
 * firewall as a `search.propose` command. The firewall holds the key, decides whether the change
 * needs a confirmation code (it does once anyone is approved to talk to any agent of the org), sends
 * the code through that agent, and pushes the OpenClaw config to every agent box with its own
 * signature. What comes back on the heartbeat updates the rows here. The difference from a model
 * provider is that there is nothing per-agent to decide: one key, one provider, every agent.
 */

type VmRow = typeof vm.$inferSelect;
type ChangeRow = typeof webSearchChange.$inferSelect;
type CredentialRow = typeof webSearchCredential.$inferSelect;
type Actor = { userId: string; memberRole: string };

const OPEN_STATUSES: WebSearchChangeStatus[] = ["queued", "awaiting_code"];

function canManage(memberRole: string): boolean {
  return hasPermission(memberRole as MemberRole, "manageLlm");
}

function keyHint(secret: string): string {
  return `…${secret.slice(-4)}`;
}

/** A placeholder shaped like the real thing, so a provider that validates its key prefix accepts it. */
function mintPlaceholder(prefix: string): string {
  return `${prefix}${randomBytes(12).toString("base64url").replace(/[^A-Za-z0-9]/g, "x")}`;
}

async function listAgents(organizationId: string): Promise<Array<VmRow & { displayName: string | null }>> {
  const rows = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")),
    with: { config: { columns: { metadata: true } } },
    orderBy: [asc(vm.createdAt)],
  });
  return rows.map((row) => ({ ...row, displayName: (row.config?.metadata as { displayName?: string } | null)?.displayName ?? null }));
}

/** One agent in a proposal: everything the firewall needs to reach its box. */
function agentRef(agent: Pick<VmRow, "id" | "name" | "domainSuffix"> & { displayName?: string | null }) {
  return { vmId: agent.id, name: agent.displayName || agent.name, hostname: agentHostname(agent) };
}

function changeView(row: ChangeRow, now: Date): WebSearchChangeView {
  return {
    id: row.id,
    credentialId: row.credentialId,
    provider: row.provider,
    kind: row.kind,
    summary: row.summary,
    status: row.status,
    tofu: row.tofu,
    sentVia: row.sentVia,
    attemptsLeft: row.attemptsLeft,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    stuck: row.status === "queued" && now.getTime() - row.createdAt.getTime() > WEB_SEARCH_CHANGE_STUCK_MS,
  };
}

function credentialView(row: CredentialRow): WebSearchCredentialView {
  return { id: row.id, provider: row.provider, hint: row.hint, state: row.state, lastError: row.lastError, updatedAt: row.updatedAt.toISOString() };
}

function firewallView(box: VmRow | null | undefined, now: Date) {
  return {
    state: (!box ? "inactive" : box.status === "running" ? "active" : "starting") as "none" | "starting" | "active" | "inactive",
    reachable: !!box?.lastSeenAt && now.getTime() - box.lastSeenAt.getTime() <= FIREWALL_REACHABLE_MS,
  };
}

// ---- the change in flight ----

/**
 * A change whose code ran out, or whose command the firewall never picked up, is expired here and
 * its credential row settled with it. Read-driven, no cron — same as the model providers.
 */
async function expireIfDue(row: ChangeRow, now: Date): Promise<ChangeRow> {
  let error: string | null = null;
  if (row.status === "awaiting_code" && row.expiresAt && row.expiresAt.getTime() < now.getTime()) error = "The code expired";
  else if (row.status === "queued") error = await staleCommandMessage(row.commandId, row.createdAt, now);
  if (!error) return row;
  // Claim it before settling: this runs on every console read, so two callers routinely find the
  // same change due at the same moment and `settleRowsAfter` is not idempotent.
  const claimed = await db
    .update(webSearchChange)
    .set({ status: "expired", error })
    .where(and(eq(webSearchChange.id, row.id), inArray(webSearchChange.status, OPEN_STATUSES)))
    .returning({ id: webSearchChange.id });
  const expired = { ...row, status: "expired" as const, error };
  if (!claimed.length) return expired; // somebody else got there first and settled it
  await settleRowsAfter(expired, "expired", null);
  return expired;
}

/** Expire what ran out; return the change still in flight for this org, if any (one per org). */
async function openChange(organizationId: string, now: Date): Promise<ChangeRow | null> {
  const rows = await db.query.webSearchChange.findMany({
    where: and(eq(webSearchChange.organizationId, organizationId), inArray(webSearchChange.status, OPEN_STATUSES)),
    orderBy: [desc(webSearchChange.createdAt)],
  });
  for (const row of rows) {
    const live = await expireIfDue(row, now);
    if (OPEN_STATUSES.includes(live.status)) return live;
  }
  return null;
}

async function requireFirewall(organizationId: string, now: Date) {
  const box = await findOrgMitmBox(organizationId);
  if (!box || box.status !== "running") {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall isn’t running yet. The search key is stored on it." });
  }
  if (!box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall hasn’t reported in recently, so it can’t accept changes right now." });
  }
  return box;
}

async function requireNoOpenChange(organizationId: string, now: Date) {
  if (await openChange(organizationId, now)) {
    throw new ORPCError("CONFLICT", { message: "Another web search change is in progress. Finish or cancel it first." });
  }
}

// ---- reads ----

export async function runGetWebSearch(organizationId: string, memberRole: string, now: Date = new Date()): Promise<WebSearchView> {
  const [box, cred, agents, states, pending, recent] = await Promise.all([
    findOrgMitmBox(organizationId),
    db.query.webSearchCredential.findFirst({ where: eq(webSearchCredential.organizationId, organizationId) }),
    listAgents(organizationId),
    db.query.webSearchAgentState.findMany({ where: eq(webSearchAgentState.organizationId, organizationId) }),
    openChange(organizationId, now),
    db.query.webSearchChange.findMany({ where: eq(webSearchChange.organizationId, organizationId), orderBy: [desc(webSearchChange.createdAt)], limit: 8 }),
  ]);
  const byVm = new Map(states.map((s) => [s.vmId, s]));
  return {
    canManage: canManage(memberRole),
    firewall: firewallView(box, now),
    providers: WEB_SEARCH_CATALOG.map((c) => ({ provider: c.id, name: c.name, blurb: c.blurb, keyUrl: c.keyUrl, keyHelp: c.keyHelp, keyExample: c.keyExample })),
    credential: cred && cred.state !== "removed" ? credentialView(cred) : null,
    defaultProvider: DEFAULT_SEARCH_PROVIDER,
    agents: agents.map((a) => {
      const s = byVm.get(a.id);
      return { vmId: a.id, name: a.name, displayName: a.displayName, status: a.status, provider: s?.provider ?? null, state: s?.state ?? null, lastError: s?.lastError ?? null };
    }),
    pending: pending ? changeView(pending, now) : null,
    recent: recent.filter((r) => r.id !== pending?.id).map((r) => changeView(r, now)),
  };
}

export async function runGetWebSearchChange(organizationId: string, changeId: string, now = new Date()): Promise<WebSearchChangeView> {
  const row = await db.query.webSearchChange.findFirst({ where: and(eq(webSearchChange.id, changeId), eq(webSearchChange.organizationId, organizationId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Change not found" });
  return changeView(await expireIfDue(row, now), now);
}

// ---- proposing ----

/**
 * The command payload every web search change carries; the key rides in the encrypted part.
 *
 * `provider` is OpenClaw's plugin id, which is also the value of `tools.web.search.provider` — the
 * firewall and the boxes never learn what "Tavily" means, only what to write where.
 */
function proposalPayload(
  change: { id: string; kind: WebSearchChangeKind },
  cred: { id: string; provider: WebSearchProvider; placeholder: string | null; hint: string | null },
  agents: Array<ReturnType<typeof agentRef>>,
  /** The provider this change pushes out, by name, for the confirmation message. */
  replaces: string | null,
): Record<string, unknown> {
  const entry = webSearchEntry(cred.provider);
  return {
    changeId: change.id,
    kind: change.kind,
    credentialId: cred.id,
    provider: entry.pluginId,
    providerName: entry.name,
    placeholder: cred.placeholder,
    hint: cred.hint,
    plugin: { id: entry.pluginId, package: entry.pluginPackage },
    baseUrl: entry.baseUrl,
    ...(entry.extraConfig ? { config: entry.extraConfig } : {}),
    swap: entry.swap,
    defaultProvider: DEFAULT_SEARCH_PROVIDER,
    ...(replaces ? { replaces } : {}),
    agents,
  };
}

async function insertChange(
  organizationId: string,
  actor: Actor | null,
  input: { kind: WebSearchChangeKind; provider: WebSearchProvider; credentialId: string; summary: string },
  now: Date,
): Promise<string> {
  const id = cuid();
  await db.insert(webSearchChange).values({
    id,
    organizationId,
    credentialId: input.credentialId,
    provider: input.provider,
    kind: input.kind,
    summary: input.summary,
    status: "queued",
    requestedByUserId: actor?.userId ?? null,
    createdAt: now,
  });
  return id;
}

async function queueProposal(
  organizationId: string,
  boxId: string,
  changeId: string,
  payload: Record<string, unknown>,
  secret: Record<string, unknown> | undefined,
  actor: Actor | null,
  summary: string,
  now: Date,
): Promise<void> {
  const command = await queueFirewallCommand({ organizationId, mitmVmId: boxId, action: "search.propose", payload, secret, requestedByUserId: actor?.userId ?? null, now });
  await db.update(webSearchChange).set({ commandId: command.id, status: "queued" }).where(eq(webSearchChange.id, changeId));
  await emit({ type: "websearch.proposed", organizationId, actorUserId: actor?.userId, payload: { changeId, kind: payload.kind, provider: payload.provider, summary } });
}

/**
 * Hand a search key to the firewall. The key goes into the command's encrypted part and is wiped
 * when the firewall picks the command up; the rows here keep a hint and the placeholder.
 *
 * `replace` covers both rotating the key of the provider already in use and switching provider: an
 * organization has one search key, because OpenClaw takes one `tools.web.search.provider`.
 */
export async function runAddWebSearchKey(organizationId: string, actor: Actor, input: AddWebSearchKeyInput, now: Date = new Date()): Promise<{ changeId: string }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const entry = webSearchEntry(input.provider);
  if (!entry.keyPattern.test(input.secret)) throw new ORPCError("BAD_REQUEST", { message: `That does not look like a ${entry.name} API key.` });
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);

  const existing = await db.query.webSearchCredential.findFirst({ where: eq(webSearchCredential.organizationId, organizationId) });
  const live = !!existing && existing.state !== "removed";
  if (live && !input.replace) {
    const current = webSearchEntry(existing!.provider).name;
    throw new ORPCError("CONFLICT", { message: `Web search already uses ${current}. Replace that key instead.` });
  }
  if (!live && input.replace) throw new ORPCError("BAD_REQUEST", { message: "Web search has no key yet." });

  const kind: WebSearchChangeKind = live ? "replace" : "add";
  const hint = keyHint(input.secret);
  const placeholder = mintPlaceholder(entry.placeholderPrefix);
  // A switch to a different provider has to say which one it pushes out, so the confirmation
  // message does too, and so the boxes know which plugin entry to clear.
  const replaces = live && existing!.provider !== input.provider ? webSearchEntry(existing!.provider).name : null;
  const replacedPlugin = live && existing!.provider !== input.provider ? webSearchEntry(existing!.provider).pluginId : null;

  // The row: new → pending until applied. A replacement keeps its hint, provider and placeholder
  // until the new key is in use (they travel in the command and land at settle time), so a change
  // nobody confirms leaves the console showing what the boxes actually have.
  const credentialId = existing?.id ?? cuid();
  if (!live) {
    await db
      .insert(webSearchCredential)
      .values({ id: credentialId, organizationId, provider: input.provider, hint, placeholder, state: "pending" })
      .onConflictDoUpdate({ target: [webSearchCredential.organizationId], set: { provider: input.provider, hint, placeholder, state: "pending", lastError: null } });
  }

  const agents = (await listAgents(organizationId)).filter((a) => a.status !== "deleting").map(agentRef);
  const summary = summarizeWebSearchChange(kind, input.provider, hint);
  const changeId = await insertChange(organizationId, actor, { kind, provider: input.provider, credentialId, summary }, now);
  const payload = proposalPayload({ id: changeId, kind }, { id: credentialId, provider: input.provider, placeholder, hint }, agents, replaces);
  if (replacedPlugin) payload.remove = [{ id: replacedPlugin }];
  await queueProposal(organizationId, box.id, changeId, payload, { secret: { apiKey: input.secret } }, actor, summary, now);
  return { changeId };
}

/** Take the key off the firewall and put every agent back on the default provider. */
export async function runRemoveWebSearchKey(organizationId: string, actor: Actor, now: Date = new Date()): Promise<{ changeId: string }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const cred = await db.query.webSearchCredential.findFirst({ where: eq(webSearchCredential.organizationId, organizationId) });
  if (!cred || cred.state === "removed") throw new ORPCError("NOT_FOUND", { message: "Web search has no key of yours." });
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);

  const agents = (await listAgents(organizationId)).map(agentRef);
  const summary = summarizeWebSearchChange("remove", cred.provider, cred.hint);
  const changeId = await insertChange(organizationId, actor, { kind: "remove", provider: cred.provider, credentialId: cred.id, summary }, now);
  const payload = proposalPayload({ id: changeId, kind: "remove" }, cred, agents, null);
  await queueProposal(organizationId, box.id, changeId, payload, undefined, actor, summary, now);
  return { changeId };
}

// ---- confirm / cancel ----

export async function runConfirmWebSearchChange(organizationId: string, actor: Actor, changeId: string, code: string, now: Date = new Date()): Promise<{ ok: true }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const change = await db.query.webSearchChange.findFirst({ where: and(eq(webSearchChange.id, changeId), eq(webSearchChange.organizationId, organizationId)) });
  if (!change) throw new ORPCError("NOT_FOUND", { message: "Change not found" });
  if (change.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "This change isn’t waiting for a code." });
  if (change.expiresAt && change.expiresAt.getTime() < now.getTime()) {
    await expireIfDue(change, now);
    throw new ORPCError("BAD_REQUEST", { message: "The code expired. Start the change again." });
  }
  const box = await requireFirewall(organizationId, now);
  const open = await listOpenCommands(box.id, now);
  if (open.some((c) => c.action === "search.confirm" && c.payload.changeId === changeId)) {
    throw new ORPCError("CONFLICT", { message: "The firewall is still checking the previous code." });
  }
  await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "search.confirm", payload: { changeId }, secret: { code }, requestedByUserId: actor.userId, now });
  return { ok: true };
}

export async function runCancelWebSearchChange(organizationId: string, actor: Actor, changeId: string, now: Date = new Date()): Promise<{ ok: true }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const change = await db.query.webSearchChange.findFirst({ where: and(eq(webSearchChange.id, changeId), eq(webSearchChange.organizationId, organizationId)) });
  if (!change) throw new ORPCError("NOT_FOUND", { message: "Change not found" });
  if (!OPEN_STATUSES.includes(change.status)) return { ok: true };
  await db.update(webSearchChange).set({ status: "cancelled" }).where(eq(webSearchChange.id, changeId));
  await settleRowsAfter(change, "cancelled", null);
  const box = await findOrgMitmBox(organizationId);
  if (box) await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "search.cancel", payload: { changeId }, requestedByUserId: actor.userId, now });
  await emit({ type: "websearch.cancelled", organizationId, actorUserId: actor.userId, payload: { changeId, kind: change.kind, provider: change.provider, summary: change.summary } });
  return { ok: true };
}

// ---- boxes coming up ----

/**
 * Ask the firewall to re-apply the org's search provider on one agent. Queued when an agent box
 * reports ready, so a re-provisioned box — which comes up with a bare OpenClaw config — gets the
 * provider back without anyone touching the console.
 */
export async function queueWebSearchPush(agent: Pick<VmRow, "id" | "name" | "domainSuffix" | "organizationId">): Promise<void> {
  const cred = await db.query.webSearchCredential.findFirst({
    where: and(eq(webSearchCredential.organizationId, agent.organizationId), inArray(webSearchCredential.state, ["pending", "active", "failed"])),
    columns: { id: true },
  });
  if (!cred) return;
  const box = await findOrgMitmBox(agent.organizationId);
  if (!box) return;
  await queueFirewallCommand({
    organizationId: agent.organizationId,
    mitmVmId: box.id,
    action: "search.push",
    payload: { vmId: agent.id, name: agent.name, hostname: agentHostname(agent) },
  });
}

/**
 * An agent was deleted: have the firewall drop it from its search store. Queued with no code — it
 * takes nothing away from anyone, and a firewall that keeps pushing to a box that no longer exists
 * reports it as failed on every later change, for good.
 */
export async function queueWebSearchForget(agent: Pick<VmRow, "id" | "organizationId">): Promise<void> {
  const box = await findOrgMitmBox(agent.organizationId);
  if (!box) return;
  await queueFirewallCommand({ organizationId: agent.organizationId, mitmVmId: box.id, action: "search.forget", payload: { vmId: agent.id } });
}

// ---- results from the firewall ----

/**
 * What one agent box reported back, kept so the console can show which boxes are on the provider.
 *
 * Every vmId is checked against this organisation's own agents first. The firewall names the boxes
 * it pushed to, and that list comes from its store rather than from the row being settled — a box
 * that was deleted while the firewall still held it would otherwise be inserted here, and
 * `web_search_agent_state.vm_id` is a foreign key, so the insert would throw inside the heartbeat
 * and cost the whole beat (no `lastSeenAt`, and then a firewall the console calls unreachable).
 */
async function recordAgentStates(
  organizationId: string,
  outcome: "applied" | "removed",
  provider: string,
  applied: string[],
  failed: Array<{ vmId: string; error: string }>,
): Promise<void> {
  const failedBy = new Map(failed.map((f) => [f.vmId, f.error]));
  const named = [...new Set([...applied, ...failedBy.keys()])];
  if (!named.length) return;
  const live = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, organizationId), inArray(vm.id, named)),
    columns: { id: true },
  });
  for (const vmId of live.map((r) => r.id)) {
    const error = failedBy.get(vmId) ?? null;
    await db
      .insert(webSearchAgentState)
      .values({ vmId, organizationId, provider: error ? null : outcome === "removed" ? null : provider, state: error ? "failed" : "active", lastError: error })
      .onConflictDoUpdate({
        target: [webSearchAgentState.vmId],
        // A box that refused keeps whatever provider it last reported: what it has is not what we
        // asked for, and saying it is on the new one would be a lie the console shows.
        set: error ? { state: "failed", lastError: error } : { provider: outcome === "removed" ? null : provider, state: "active", lastError: null },
      });
  }
}

/**
 * The rows after a change settles. `data` is the firewall's result data (`applied`, `failed`);
 * `payload` the proposal that carried it (a replacement's new hint, provider and placeholder live
 * there until it is applied).
 */
async function settleRowsAfter(
  change: ChangeRow,
  outcome: "applied" | "failed" | "cancelled" | "expired",
  data: Record<string, unknown> | null,
  payload: Record<string, unknown> | null = null,
): Promise<void> {
  const cred = change.credentialId ? await db.query.webSearchCredential.findFirst({ where: eq(webSearchCredential.id, change.credentialId) }) : null;
  if (!cred) return;
  const set: Partial<typeof webSearchCredential.$inferInsert> = {};
  if (outcome === "applied") {
    if (change.kind === "remove") {
      set.state = "removed";
      set.hint = null;
      set.placeholder = null;
    } else {
      set.state = "active";
      set.lastError = null;
      if (change.kind === "replace") {
        set.provider = change.provider;
        if (typeof payload?.hint === "string") set.hint = payload.hint;
        if (typeof payload?.placeholder === "string") set.placeholder = payload.placeholder;
      }
    }
  } else if (outcome === "failed") {
    if (change.kind === "add") {
      set.state = "failed";
      set.lastError = change.error ?? "The firewall couldn’t apply this change";
    } else if (change.kind === "replace") set.lastError = change.error ?? "The new key wasn’t applied";
  } else if (cred.state === "pending" && change.kind === "add") {
    set.state = "removed"; // never applied: leave nothing half set up
  }
  if (Object.keys(set).length) await db.update(webSearchCredential).set(set).where(eq(webSearchCredential.id, cred.id));

  if (outcome === "applied") {
    const applied = Array.isArray(data?.applied) ? (data!.applied as string[]) : [];
    const failed = Array.isArray(data?.failed) ? (data!.failed as Array<{ vmId: string; error: string }>) : [];
    await recordAgentStates(cred.organizationId, change.kind === "remove" ? "removed" : "applied", webSearchEntry(change.provider).pluginId, applied, failed);
  }
}

/** A `search.*` command settled on the firewall's heartbeat. Called by `recordFirewallHeartbeat`. */
export async function onWebSearchCommandResult(box: VmRow, row: FirewallCommandRow): Promise<void> {
  const result = row.result;
  const data = (result?.data ?? {}) as Record<string, unknown>;
  const status = result?.status ?? (result?.ok ? "applied" : "failed");

  if (row.action === "search.forget") return; // nothing to settle: the agent row is already gone

  if (row.action === "search.push") {
    const vmId = typeof row.payload.vmId === "string" ? row.payload.vmId : null;
    if (!vmId) return;
    const failed = Array.isArray(data.failed) ? (data.failed as Array<{ vmId: string; error: string }>) : [];
    const provider = typeof data.provider === "string" ? data.provider : null;
    if (result?.ok && failed.length === 0) {
      // No `applied` list on a push that had nothing to do; then there is nothing to record either.
      if (provider) await recordAgentStates(box.organizationId, "applied", provider, [vmId], []);
    } else {
      const error = failed[0]?.error ?? result?.message ?? "not applied";
      await recordAgentStates(box.organizationId, "applied", provider ?? "", [], [{ vmId, error }]);
      await emit({ type: "websearch.failed", organizationId: box.organizationId, payload: { vmId, kind: "push", summary: "Re-apply the web search provider after the box came up", error } });
    }
    return;
  }

  const changeId = typeof row.payload.changeId === "string" ? row.payload.changeId : null;
  if (!changeId) return;
  const change = await db.query.webSearchChange.findFirst({ where: eq(webSearchChange.id, changeId) });
  if (!change || !OPEN_STATUSES.includes(change.status)) return;

  const summary = typeof data.summary === "string" && data.summary ? data.summary : change.summary;
  const set: Partial<typeof webSearchChange.$inferInsert> = { summary };
  let outcome: "applied" | "failed" | "expired" | "cancelled" | null = null;
  switch (status) {
    case "applied": {
      set.status = "applied";
      set.tofu = data.tofu === true;
      // Applied by the firewall, but an agent box may still have refused it: the history line is
      // the only place that says so.
      const perAgent = Array.isArray(data.failed) ? (data.failed as Array<{ error: string }>).map((f) => f.error) : [];
      set.error = perAgent.length ? perAgent.join("; ") : null;
      outcome = "applied";
      break;
    }
    case "awaiting_code":
      set.status = "awaiting_code";
      set.sentVia = typeof data.sentVia === "string" ? data.sentVia : null;
      set.expiresAt = typeof data.expiresAt === "string" ? new Date(data.expiresAt) : null;
      set.attemptsLeft = typeof data.attemptsLeft === "number" ? data.attemptsLeft : null;
      break;
    case "invalid_code": {
      const left = typeof data.attemptsLeft === "number" ? data.attemptsLeft : 0;
      set.attemptsLeft = left;
      if (left <= 0) {
        set.status = "failed";
        set.error = "Too many wrong codes. Start the change again.";
        outcome = "failed";
      }
      break;
    }
    case "expired":
      set.status = "expired";
      set.error = "The code expired";
      outcome = "expired";
      break;
    case "cancelled":
      set.status = "cancelled";
      outcome = "cancelled";
      break;
    default:
      set.status = "failed";
      set.error = result?.message || "The firewall couldn’t apply this change";
      outcome = "failed";
  }
  await db.update(webSearchChange).set(set).where(eq(webSearchChange.id, change.id));
  if (!outcome) return;

  const settled = { ...change, ...set } as ChangeRow;
  // The proposal, for the hint and placeholder a replacement carries: a `search.confirm` command's
  // own payload holds only the change id.
  const proposal =
    row.action === "search.propose" || !change.commandId
      ? row
      : await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, change.commandId), columns: { payload: true } });
  await settleRowsAfter(settled, outcome, data, proposal?.payload ?? row.payload);
  if (outcome === "applied" || outcome === "failed") {
    await emit({
      type: outcome === "applied" ? "websearch.applied" : "websearch.failed",
      organizationId: box.organizationId,
      actorUserId: change.requestedByUserId,
      payload: { changeId: change.id, kind: change.kind, provider: change.provider, summary, sentVia: set.sentVia ?? change.sentVia, tofu: set.tofu ?? false, error: set.error ?? null },
    });
  }
}
