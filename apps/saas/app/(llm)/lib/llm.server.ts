import "server-only";
import { isSelfHosted } from "@/lib/runtime-env";
import { clearModelProblems, sweepOrg } from "@/app/(problems)/lib/problems.server";
import { randomBytes } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { and, asc, desc, eq, gt, inArray, isNull, ne, notExists, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import {
  agentLlmBinding,
  llmChange,
  llmCredential,
  type AgentLlmBoxStatus,
  type AgentLlmRole,
  type LlmChangeKind,
  type LlmChangeStatus,
  type AgentLlmBindingState,
  type LlmCredentialKind,
  type LlmProvider,
} from "@/lib/db/schema/llm";
import { decryptSecret, encryptSecret, type EncryptedSecret } from "@/lib/secrets-crypto";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { getVmLlmModels, getVmLlmStatus } from "@/app/(vm)/lib/vm-command";
import type { BoxRead, BoxReadOptions } from "@/app/(vm)/lib/box-read";
import { findOrgMitmBox, isConsoleContainerFirewall, listOpenCommands, queueFirewallCommand, staleCommandMessage, type FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_REACHABLE_MS } from "@/app/(mitm)/lib/firewall.schema";
import type { FirewallCommandResult } from "@/lib/db/schema/vm";
import {
  LLM_CATALOG,
  isForAgents,
  isIncluded,
  LLM_CHANGE_STUCK_MS,
  LLM_LOGIN_TTL_MS,
  LLM_PUSH_HISTORY_MS,
  LLM_PUSH_RETRY_WINDOW_MS,
  LLM_REBIND_HISTORY_ROWS,
  MEMORY_LIVE_STATES,
  llmPushRetryPlan,
  llmPushRetrying,
  catalogEntry,
  memoryMatches,
  wantedMemoryOf,
  normalizedModelRef,
  pinnedModelRef,
  roleLabel,
  shouldAutoBind,
  type AddCredentialInput,
  type AgentLlmBindingView,
  type AgentLlmLive,
  type AgentMemorySearch,
  type AgentLlmView,
  type BindInput,
  type LlmCatalogEntry,
  type LlmChangeView,
  type LlmCredentialView,
  type LlmProvidersView,
  type LlmPushAttempt,
  type LlmPushRetryPlan,
  type IncludedEmbeddings,
  type IncludedEmbeddingsOff,
  type RebindHistoryRow,
  modelDisplayName,
  NEW_AGENT_SENT_VIA,
  providerCard,
  type LlmCheckView,
  type NewAgentModelView,
} from "./llm.schema";
import { llmCheckLine, type LlmCheckData } from "@controlclaw/console-ui/lib/llm-check";
import { CODEX_OAUTH, codexPlaceholder, decodeOpenAIAccount, exchangeDeviceCode, pollDeviceLogin, startDeviceLogin } from "./codex-device-flow";
import { INCLUDED_EMBEDDING_MODEL_IDS } from "./included-ai";
import { includedAiPaused } from "./gateway-credit.server";
import { includedEmbeddingsFor, includedEmbeddingsStatus } from "./memory-embeddings.server";
import { LLM_CONFIRM_READ_EVERY_MS, isAgentRefusal, isAgentTimeout, planBoxSync, type BoxModelReport } from "./box-sync";
import { boxErrorMessage } from "@/lib/box-error";

/**
 * Model providers, control-plane side (docs/features/llm-providers.md).
 *
 * The console collects a key (or runs the ChatGPT device login) and hands the result to the
 * org's firewall as an `llm.propose` command. The firewall holds the secrets, decides whether the
 * change needs a confirmation code (it does once anyone is approved to talk to any agent of the
 * org), sends the code through that agent, and pushes the config to the agent boxes with its own
 * signature. What comes back through the heartbeat updates the rows here. Reads of the live state
 * (what a box uses, its model catalog) go to the agent box directly, since they change nothing.
 */

type VmRow = typeof vm.$inferSelect;
type ChangeRow = typeof llmChange.$inferSelect;
type CredentialRow = typeof llmCredential.$inferSelect;
type BindingRow = typeof agentLlmBinding.$inferSelect;
type Actor = { userId: string; memberRole: string };

const OPEN_STATUSES: LlmChangeStatus[] = ["awaiting_login", "queued", "awaiting_code"];

/** Test hook for the device login. */
let fetchForOpenAI: typeof fetch = fetch;
export function setOpenAIFetch(f: typeof fetch) {
  fetchForOpenAI = f;
}

function canManage(memberRole: string): boolean {
  return hasPermission(memberRole as MemberRole, "manageLlm");
}

export function keyHint(secret: string): string {
  return `…${secret.slice(-4)}`;
}

/**
 * A placeholder shaped like the real thing: OpenClaw checks OpenAI keys against `^sk-` and wants
 * an Anthropic setup token of at least 80 characters, so tokens get a long random tail.
 */
function mintPlaceholder(prefix: string, bytes = 12): string {
  return `${prefix}${randomBytes(bytes).toString("base64url").replace(/[^A-Za-z0-9]/g, "x")}`;
}

/** Provisional summary until the firewall's own arrives (rust/bins/mitm-agent/src/channels/llm/mod.rs `summarize`). */
export function summarizeChange(
  kind: LlmChangeKind,
  provider: LlmProvider,
  d: { credKind?: LlmCredentialKind | null; hint?: string | null; label?: string | null; agentName?: string | null; model?: string | null; role?: AgentLlmRole; replaces?: string | null },
): string {
  const name = catalogEntry(provider).name;
  const short = d.model ? d.model.slice(d.model.indexOf("/") + 1) : "";
  switch (kind) {
    case "add":
      if (isIncluded(provider)) return `Turn on the ${name.toLowerCase()} from your plan`;
      return d.credKind === "oauth" ? `Connect ${name} (${d.label ?? d.hint ?? "account"})` : `Add ${name} key (${d.hint ?? "key"})`;
    case "replace":
      if (isIncluded(provider)) return `Renew the key behind the ${name.toLowerCase()}`;
      return d.credKind === "oauth" ? `Reconnect ${name} (${d.label ?? d.hint ?? "account"})` : `Replace the ${name} key (${d.hint ?? "new key"})`;
    case "remove":
      return `Remove ${name} from the organization`;
    case "bind":
      return `Use ${name} ${short} on ${d.agentName ?? "the agent"} as the ${roleLabel(d.role ?? "primary")}${d.replaces ? `, replacing ${d.replaces}` : ""}`;
    case "set_model":
      return `Switch ${d.agentName ?? "the agent"}'s ${roleLabel(d.role ?? "primary")} to ${name} ${short}${d.replaces ? `, replacing ${d.replaces}` : ""}`;
    case "unbind":
      return `Stop using ${name} on ${d.agentName ?? "the agent"}`;
  }
}

async function loadAgent(organizationId: string, vmId: string): Promise<VmRow & { displayName: string | null }> {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")),
    with: { config: { columns: { metadata: true } } },
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Agent not found" });
  const displayName = (row.config?.metadata as { displayName?: string } | null)?.displayName ?? null;
  return { ...row, displayName };
}

async function listAgents(organizationId: string): Promise<Array<VmRow & { displayName: string | null }>> {
  const rows = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")),
    with: { config: { columns: { metadata: true } } },
    orderBy: [asc(vm.createdAt)],
  });
  return rows.map((row) => ({ ...row, displayName: (row.config?.metadata as { displayName?: string } | null)?.displayName ?? null }));
}

/**
 * One agent in a proposal. `isPrimary` rides along for firewalls still running the mitm-agent from
 * before the two slots: they read that flag and nothing else, and boxes are not updated in place.
 */
function agentRef(agent: Pick<VmRow, "id" | "name" | "domainSuffix"> & { transportName?: string | null; displayName?: string | null }, model: string, role: AgentLlmRole, entry: LlmCatalogEntry) {
  return { vmId: agent.id, name: agent.displayName || agent.name, hostname: agentHostname(agent), model: pinnedModelRef(model, entry), role, isPrimary: role === "primary" };
}

function changeView(row: ChangeRow, now: Date): LlmChangeView {
  return {
    id: row.id,
    vmId: row.vmId,
    credentialId: row.credentialId,
    provider: row.provider,
    kind: row.kind,
    summary: row.summary,
    status: row.status,
    tofu: row.tofu,
    sentVia: row.sentVia === NEW_AGENT_SENT_VIA ? null : row.sentVia,
    withNewAgent: row.sentVia === NEW_AGENT_SENT_VIA,
    attemptsLeft: row.attemptsLeft,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    login: row.status === "awaiting_login" && row.loginUserCode && row.loginVerifyUrl ? { userCode: row.loginUserCode, verifyUrl: row.loginVerifyUrl } : null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    stuck: row.status === "queued" && now.getTime() - row.createdAt.getTime() > LLM_CHANGE_STUCK_MS,
  };
}

function credentialView(row: CredentialRow, agents: number): LlmCredentialView {
  return {
    id: row.id,
    provider: row.provider,
    kind: row.kind,
    label: row.label,
    hint: row.hint,
    state: row.state,
    isDefault: row.isDefault,
    mode: row.mode,
    lastError: row.lastError,
    agents,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function bindingView(row: BindingRow, provider: LlmProvider, retrying = false, confirming = false): AgentLlmBindingView {
  return {
    id: row.id,
    credentialId: row.credentialId,
    provider,
    model: normalizedModelRef(row.model, catalogEntry(provider)),
    role: row.role,
    state: row.state,
    boxStatus: row.boxStatus,
    lastError: row.lastError,
    retrying: row.state === "failed" && retrying,
    confirming: row.state === "pending" && confirming,
  };
}

function firewallView(box: VmRow | null | undefined, now: Date) {
  return {
    state: (!box ? "inactive" : box.status === "running" ? "active" : "starting") as "none" | "starting" | "active" | "inactive",
    reachable: !!box?.lastSeenAt && now.getTime() - box.lastSeenAt.getTime() <= FIREWALL_REACHABLE_MS,
  };
}

// ---- the change in flight ----

/** What an expired change says when it was the code that ran out, not the command that went missing. */
export const CODE_EXPIRED = "The code expired";

/**
 * A change whose code ran out, whose login was never approved, or whose command the firewall
 * never picked up is expired here, and its rows settled with it. Read-driven, no cron.
 */
async function expireIfDue(row: ChangeRow, now: Date): Promise<ChangeRow> {
  let error: string | null = null;
  if (row.status === "awaiting_code" && row.expiresAt && row.expiresAt.getTime() < now.getTime()) error = CODE_EXPIRED;
  else if (row.status === "awaiting_login" && now.getTime() - row.createdAt.getTime() > LLM_LOGIN_TTL_MS) error = "The login wasn’t approved in time";
  else if (row.status === "queued") error = await staleCommandMessage(row.commandId, row.createdAt, now);
  if (!error) return row;
  // Claim it before settling anything. This runs on every firewall heartbeat now, not only on a
  // console read, so two callers routinely find the same change due at the same moment — and
  // `settleRowsAfter` is not idempotent: it moves credentials, emits events and can promote a new
  // default. Only the caller whose UPDATE actually changed a row goes on to settle it.
  const claimed = await db
    .update(llmChange)
    .set({ status: "expired", error, loginCiphertext: null })
    .where(and(eq(llmChange.id, row.id), inArray(llmChange.status, OPEN_STATUSES)))
    .returning({ id: llmChange.id });
  const expired = { ...row, status: "expired" as const, error };
  if (!claimed.length) return expired; // somebody else got there first and settled it
  await settleRowsAfter(expired, "expired", null, null);
  return expired;
}

/** Expire what ran out; return the change still in flight for this org, if any (one per org). */
async function openChange(organizationId: string, now: Date): Promise<ChangeRow | null> {
  const rows = await db.query.llmChange.findMany({
    where: and(eq(llmChange.organizationId, organizationId), inArray(llmChange.status, OPEN_STATUSES)),
    orderBy: [desc(llmChange.createdAt)],
  });
  for (const row of rows) {
    const live = await expireIfDue(row, now);
    if (OPEN_STATUSES.includes(live.status)) return live;
  }
  return null;
}

/**
 * Is a change still with the firewall for this organisation? Expiry is read-driven, so asking
 * this is also what clears a change nobody ever picked up — which is why the firewall's own beat
 * asks it, rather than keeping a cheaper count of its own: a `queued` change the firewall never
 * took would otherwise block every later change until someone opened a console page.
 */
export async function hasOpenLlmChange(organizationId: string, now: Date = new Date()): Promise<boolean> {
  return !!(await openChange(organizationId, now));
}

async function requireFirewall(organizationId: string, now: Date) {
  const box = await findOrgMitmBox(organizationId);
  if (!box || box.status !== "running") {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall isn’t running yet. Model providers are held by it." });
  }
  if (!box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall hasn’t reported in recently, so it can’t take changes right now." });
  }
  return box;
}

async function requireNoOpenChange(organizationId: string, now: Date) {
  if (await openChange(organizationId, now)) {
    throw new ORPCError("CONFLICT", { message: "Another model provider change is in progress. Finish or cancel it first." });
  }
}

// ---- reads ----

async function bindingCounts(organizationId: string): Promise<Map<string, number>> {
  const rows = await db.query.agentLlmBinding.findMany({
    where: and(eq(agentLlmBinding.organizationId, organizationId), ne(agentLlmBinding.state, "removed")),
    columns: { credentialId: true },
  });
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.credentialId, (counts.get(r.credentialId) ?? 0) + 1);
  return counts;
}

/** Providers an agent can answer with, that a customer supplies themselves. */
const OWN_AGENT_PROVIDERS = LLM_CATALOG.filter((c) => isForAgents(c) && !isIncluded(c.id)).map((c) => c.id);

/**
 * Does the organisation hold a model provider of its own that an agent could answer with?
 *
 * Both filters are load-bearing. The firewall's own AI-review key (`vercel_gateway`,
 * `forAgents: false`) is never bound to an agent, so an org that set up AI review has no provider
 * as far as its agents are concerned. And a key the provider refused (`failed`) is not a provider
 * either: the agent it sits on answers 401 to everything.
 *
 * `controlclaw_included` is left out on purpose. The only caller runs when there is no
 * `org_ai_quota` row, so an included credential without one is a key we can no longer manage, and
 * provisioning it again (as a `replace`) is the right answer.
 */
export async function hasOwnAgentProvider(organizationId: string): Promise<boolean> {
  const row = await db.query.llmCredential.findFirst({
    where: and(
      eq(llmCredential.organizationId, organizationId),
      inArray(llmCredential.provider, OWN_AGENT_PROVIDERS),
      inArray(llmCredential.state, ["pending", "active"]),
    ),
    columns: { id: true },
  });
  return !!row;
}

export async function runListProviders(organizationId: string, memberRole: string, now: Date = new Date()): Promise<LlmProvidersView> {
  const [box, credentials, counts, agents, pending, recent, bindings] = await Promise.all([
    findOrgMitmBox(organizationId),
    db.query.llmCredential.findMany({ where: eq(llmCredential.organizationId, organizationId) }),
    bindingCounts(organizationId),
    listAgents(organizationId),
    openChange(organizationId, now),
    db.query.llmChange.findMany({ where: eq(llmChange.organizationId, organizationId), orderBy: [desc(llmChange.createdAt)], limit: 10 }),
    db.query.agentLlmBinding.findMany({ where: and(eq(agentLlmBinding.organizationId, organizationId), ne(agentLlmBinding.state, "removed")) }),
  ]);
  const byProvider = new Map(credentials.map((c) => [c.provider, c]));
  const byId = new Map(credentials.map((c) => [c.id, c]));
  return {
    canManage: canManage(memberRole),
    firewall: firewallView(box, now),
    // The included AI tokens have their own card (`IncludedAiCard`): they are not a key anyone
    // pastes, and they cannot be removed.
    providers: LLM_CATALOG.filter((c) => !isIncluded(c.id)).map((c) => {
      const row = byProvider.get(c.id);
      return providerCard(c.id, row && row.state !== "removed" ? credentialView(row, counts.get(row.id) ?? 0) : null);
    }),
    agents: agents.map((a) => {
      const mine = bindings.filter((b) => b.vmId === a.id);
      // Like bindingView: never show a provider id we have retired.
      const shown = (role: AgentLlmRole) => {
        // Strictly by slot: a binding whose change is still with the firewall holds none yet.
        const b = mine.find((x) => x.role === role);
        const provider = b ? byId.get(b.credentialId)?.provider : undefined;
        if (!b || !provider) return { ref: null, label: null };
        return {
          ref: normalizedModelRef(b.model, catalogEntry(provider)),
          // What a person would call it. The included tokens store `controlclaw/vendor/model`,
          // which is three segments of machine detail where the card has room for "Kimi K2.6".
          label: modelDisplayName(b.model, provider),
        };
      };
      const primary = shown("primary");
      const fallback = shown("secondary");
      return {
        vmId: a.id,
        name: a.name,
        displayName: a.displayName,
        status: a.status,
        primary: primary.ref,
        primaryLabel: primary.label,
        fallback: fallback.ref,
        fallbackLabel: fallback.label,
      };
    }),
    pending: pending ? changeView(pending, now) : null,
    recent: recent.filter((r) => r.id !== pending?.id).map((r) => changeView(r, now)),
  };
}

/**
 * How to describe the agent's memory search: what the box reports, measured against what its
 * bindings say it should have. `undefined` from the box is an agent build from before memory
 * search — it cannot say, so neither do we.
 *
 * Matched against `wanted`, not just "is anything set": a box still carrying the block from a
 * credential the organisation has since dropped would otherwise be reported as semantic search
 * paid for by tokens it no longer has, and stay that way until the next push.
 */
function memoryState(
  reported: { provider: string | null; model: string | null; indexError?: string | null } | undefined,
  wanted: LlmCatalogEntry["memory"] | null,
  /** The agent holds a credential OpenClaw finds its own embeddings from (`ownEmbeddings`). */
  ownKey = false,
  /** Why the organisation's included tokens cannot pay, when they cannot. */
  off: IncludedEmbeddingsOff | null = null,
): AgentMemorySearch | null {
  if (!reported) return null;
  if (memoryMatches(reported, wanted) && wanted) return "semantic";
  // Not what we would write, but a provider all the same: somebody set it themselves, and
  // "keyword only" would be plainly untrue.
  if (reported.provider && !reported.indexError) return wanted ? "starting" : "semantic-own";
  // It should have it and does not: the hourly sweep is on its way.
  if (wanted) return "starting";
  // Nothing set and nothing wanted. An OpenAI key is the one case where that is search by meaning
  // rather than the absence of it: OpenClaw resolves the embeddings from the key and writes no
  // config, so the box has nothing to report.
  if (ownKey) return "semantic-key";
  // Otherwise the line says what, if anything, would change it.
  if (off === "can_enable") return "keyword-can-enable";
  if (off === "exhausted") return "keyword-exhausted";
  // No included AI to point at on a self-hosted console: only the agent's own key would change it.
  if (isSelfHosted()) return "keyword-own-key";
  return "keyword";
}

async function liveRead(
  agent: VmRow,
  providers: string[],
  wantsMemory: LlmCatalogEntry["memory"] | null,
  readBox = true,
  ownKeyEmbeddings = false,
  includedOff: IncludedEmbeddingsOff | null = null,
): Promise<AgentLlmLive> {
  const nothing = (boxRead: BoxRead): AgentLlmLive => ({ boxRead, status: null, memory: null, models: {} });
  // Nothing answers on a box that is not running, so not asking is the answer, not a deferral.
  if (agent.status !== "running") return nothing("unreachable");
  if (!readBox) return nothing("deferred");
  try {
    const s = await getVmLlmStatus(agent);
    const models: AgentLlmLive["models"] = {};
    await Promise.all(
      providers.map(async (p) => {
        try {
          models[p] = (await getVmLlmModels(agent, p)).models;
        } catch (error) {
          console.warn("[llm] model list failed", { vmId: agent.id, provider: p, error: (error as Error).message });
        }
      }),
    );
    return { boxRead: "ok", status: { primary: s.model.primary, fallbacks: s.model.fallbacks, providers: s.providers }, memory: memoryState(s.memory, wantsMemory, ownKeyEmbeddings, includedOff), models };
  } catch (error) {
    console.warn("[llm] live read failed", { vmId: agent.id, error: (error as Error).message });
    return nothing("unreachable");
  }
}

export async function runListAgentLlm(
  organizationId: string,
  vmId: string,
  memberRole: string,
  now: Date = new Date(),
  { readBox = true }: BoxReadOptions = {},
): Promise<AgentLlmView> {
  // Nothing here needs the agent row first, so it joins the round instead of preceding it.
  const [agent, box, credentials, counts, firstBindings, pending, recent, includedPaused, pushPlans] = await Promise.all([
    loadAgent(organizationId, vmId),
    findOrgMitmBox(organizationId),
    db.query.llmCredential.findMany({ where: and(eq(llmCredential.organizationId, organizationId), ne(llmCredential.state, "removed")) }),
    bindingCounts(organizationId),
    db.query.agentLlmBinding.findMany({ where: and(eq(agentLlmBinding.vmId, vmId), ne(agentLlmBinding.state, "removed")) }),
    openChange(organizationId, now),
    db.query.llmChange.findMany({ where: and(eq(llmChange.organizationId, organizationId), eq(llmChange.vmId, vmId)), orderBy: [desc(llmChange.createdAt)], limit: 8 }),
    includedAiPaused(now),
    llmPushRetryPlans(organizationId, [vmId], now),
  ]);
  let retrying = llmPushRetrying(pushPlans.get(vmId) ?? { kind: "idle" });
  const byId = new Map(credentials.map((c) => [c.id, c]));
  const readSince = new Date();
  const memoryBindings = firstBindings.flatMap((b) => (byId.get(b.credentialId) ? [{ provider: byId.get(b.credentialId)!.provider, state: b.state }] : []));
  // `box` is already read above for the page header, so holding `can_enable` to the same "is
  // there a firewall to give the key to" test as the card's button costs nothing.
  const included = await includedEmbeddingsStatus(organizationId, { hasFirewall: !!box });
  const live = await liveRead(
    agent,
    [...new Set(credentials.map((c) => catalogEntry(c.provider).openclawProvider))],
    wantedMemoryOf(memoryBindings, included.pays),
    readBox,
    memoryBindings.some((b) => (MEMORY_LIVE_STATES as readonly string[]).includes(b.state) && catalogEntry(b.provider).ownEmbeddings),
    included.off,
  );
  let bindings = firstBindings;
  // The box is the truth for what the agent runs: settle the rows against it before showing them.
  if (live.status) {
    const changed = await syncAgentLlmFromBox(agent, live.status, now, readSince).catch((error) => {
      console.error("[llm] box sync failed", { vmId, error });
      return false;
    });
    if (changed) {
      bindings = await db.query.agentLlmBinding.findMany({ where: and(eq(agentLlmBinding.vmId, vmId), ne(agentLlmBinding.state, "removed")) });
      // A binding the box did not take has just had a push queued for it: "Applying model…".
      retrying = llmPushRetrying((await llmPushRetryPlans(organizationId, [vmId], now)).get(vmId) ?? { kind: "idle" });
    }
  }
  // A pending binding with no change in flight for this agent is one the box has not confirmed yet.
  const confirming = !pending || (pending.vmId !== null && pending.vmId !== vmId);
  if (live.status) {
    const boxStatus: AgentLlmBoxStatus = { ...live.status, memory: live.memory, at: now.toISOString() };
    for (const b of bindings) {
      b.boxStatus = boxStatus;
      void db.update(agentLlmBinding).set({ boxStatus }).where(eq(agentLlmBinding.id, b.id)).catch(() => undefined);
    }
  }
  return {
    vm: { id: agent.id, name: agent.name, displayName: agent.displayName, status: agent.status },
    canManage: canManage(memberRole),
    firewall: firewallView(box, now),
    credentials: credentials.map((c) => credentialView(c, counts.get(c.id) ?? 0)),
    bindings: bindings.filter((b) => byId.has(b.credentialId)).map((b) => bindingView(b, byId.get(b.credentialId)!.provider, retrying, confirming)),
    pending: pending ? changeView(pending, now) : null,
    recent: recent.filter((r) => r.id !== pending?.id).map((r) => changeView(r, now)),
    live,
    // Only when this agent is actually on the included tokens: an organisation whose agents run on
    // its own keys has nothing to read here, and saying so anyway would be noise.
    includedPaused: includedPaused && bindings.some((b) => isIncluded(byId.get(b.credentialId)?.provider ?? "openai")),
  };
}

// ---- the live check ----

/** How long a check waits for the firewall before it says the firewall did not answer. */
const LLM_CHECK_ANSWER_MS = 60_000;
/**
 * How long a check stands. A check of the same credential asked within it takes the one already
 * running, or its answer, and nothing new is queued, so an agent calling `model_check` in a loop
 * sends the provider nothing more. The firewall keeps its own answers as long (`CHECK_REUSE_MS`).
 */
export const LLM_CHECK_REUSE_MS = 60_000;

/**
 * Check one key or sign-in at its provider now: queue `llm.check` on the firewall, then read the
 * answer back. The firewall takes a command on its next beat (a few seconds), so the first call
 * answers `pending` with the command's id and the page asks again with it, as the health check does.
 * The secret never leaves the firewall; what comes back is what the provider answered.
 *
 * What a check changes is done when its result lands (`onLlmCheckLanding`), not here.
 */
export async function runCheckLlmCredential(
  organizationId: string,
  actor: Actor,
  input: { credentialId: string; commandId?: string },
  now: Date = new Date(),
): Promise<LlmCheckView> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  return checkLlmCredential(organizationId, actor.userId, input, now);
}

/**
 * `runCheckLlmCredential` with no permission check: for an agent checking the credential its own
 * model uses (the agents' MCP, `model_check`), which the caller has already found.
 */
export async function checkLlmCredential(
  organizationId: string,
  requestedByUserId: string | null,
  input: { credentialId: string; commandId?: string },
  now: Date = new Date(),
): Promise<LlmCheckView> {
  const cred = await db.query.llmCredential.findFirst({
    where: and(eq(llmCredential.id, input.credentialId), eq(llmCredential.organizationId, organizationId), ne(llmCredential.state, "removed")),
  });
  if (!cred) throw new ORPCError("NOT_FOUND", { message: "Provider not found" });
  const words = { provider: catalogEntry(cred.provider).name, signIn: cred.kind === "oauth" };
  const done = (data: LlmCheckData | "no_firewall" | "timeout", at: Date = now): LlmCheckView => ({ state: "done", line: llmCheckLine(data, words), checkedAt: at.toISOString() });
  const box = await findOrgMitmBox(organizationId);
  if (!box || !firewallView(box, now).reachable) return done("no_firewall");
  const ofThisCheck = and(eq(firewallCommand.organizationId, organizationId), eq(firewallCommand.mitmVmId, box.id), eq(firewallCommand.action, "llm.check"));
  let row: FirewallCommandRow | undefined;
  if (input.commandId) {
    row = await db.query.firewallCommand.findFirst({ where: and(ofThisCheck, eq(firewallCommand.id, input.commandId)) });
    if (!row || row.payload.credentialId !== cred.id) throw new ORPCError("NOT_FOUND", { message: "That check is gone. Run it again." });
  } else {
    // The check of this credential still running, or answered within the last minute: the same one.
    row = await db.query.firewallCommand.findFirst({
      where: and(
        ofThisCheck,
        sql`${firewallCommand.payload}->>'credentialId' = ${cred.id}`,
        gt(firewallCommand.createdAt, new Date(now.getTime() - LLM_CHECK_REUSE_MS)),
        ne(firewallCommand.status, "expired"),
      ),
      orderBy: desc(firewallCommand.createdAt),
    });
    if (!row) {
      const { id } = await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "llm.check", payload: { credentialId: cred.id }, requestedByUserId, now });
      return { state: "pending", commandId: id };
    }
  }
  if (row.status === "queued" || row.status === "sent") {
    if (now.getTime() - row.createdAt.getTime() > LLM_CHECK_ANSWER_MS) return done("timeout");
    return { state: "pending", commandId: row.id };
  }
  if (row.status === "expired") return done("timeout");
  // A firewall older than the check answers "unknown action", with no data: `llmCheckLine` says to update it.
  return done((row.result?.data ?? {}) as LlmCheckData, input.commandId ? now : row.updatedAt);
}

/**
 * A check's answer, as it lands, and before its command reads as done: the page waits for done and
 * then reads the credential again, so the credential must already be what the check found. Called by
 * `recordFirewallHeartbeat` before `settleFirewallResult`, for a result whose command is an
 * `llm.check` not settled yet (a replayed beat finds none).
 *
 * A ChatGPT sign-in the provider took again is a provider again here: the firewall has cleared its
 * own failure (`take_refresh`), so the console follows. A refused one needs nothing: the firewall
 * reports it as `llm.refresh:<id>`, the same report a timed refresh sends (`onLlmRefreshReport`). A
 * key's state does not change on a check: the line says what the provider answered, and the person
 * decides.
 */
export async function onLlmCheckLanding(box: VmRow, result: { command_id: string; data?: Record<string, unknown> | null }): Promise<void> {
  // Only a check that worked changes anything; every other result on the beat costs no query.
  if ((result.data as LlmCheckData | null | undefined)?.result !== "ok") return;
  const row = await db.query.firewallCommand.findFirst({
    where: and(eq(firewallCommand.id, result.command_id), eq(firewallCommand.mitmVmId, box.id), eq(firewallCommand.action, "llm.check"), inArray(firewallCommand.status, ["queued", "sent"])),
    columns: { payload: true, requestedByUserId: true },
  });
  if (!row) return;
  const credentialId = typeof row.payload.credentialId === "string" ? row.payload.credentialId : null;
  if (!credentialId) return;
  const cred = await db.query.llmCredential.findFirst({ where: and(eq(llmCredential.id, credentialId), eq(llmCredential.organizationId, box.organizationId)) });
  if (!cred || cred.kind !== "oauth") return;
  await reviveCredential(cred, "check", row.requestedByUserId);
}

/**
 * A failed credential the provider takes again: active, without its error, its default flag back
 * if it had one, and a line on the Activity page. From a person's Check of a sign-in (`llm.check`),
 * or the firewall's report that a key its timed check had failed works again (`llm.refresh:<id>`
 * with `ok`, T-famfix). Conditional, so two of them change it once.
 */
async function reviveCredential(cred: typeof llmCredential.$inferSelect, kind: "check" | "report", actorUserId?: string | null): Promise<void> {
  if (cred.state !== "failed") return;
  const updated = await db
    .update(llmCredential)
    .set({ state: "active", lastError: null })
    .where(and(eq(llmCredential.id, cred.id), eq(llmCredential.state, "failed")))
    .returning({ id: llmCredential.id });
  if (!updated.length) return;
  await adoptDefaultAfterRevival(cred);
  await emit({ type: "llm.synced", organizationId: cred.organizationId, actorUserId: actorUserId ?? undefined, payload: { provider: cred.provider, kind, summary: `${credentialName(cred)} works again` } });
  await sweepOrg(cred.organizationId).catch((error) => console.error("[llm] problems sweep after a recovery failed", { error }));
}

export async function runGetLlmChange(organizationId: string, changeId: string, now = new Date()): Promise<LlmChangeView> {
  const row = await db.query.llmChange.findFirst({ where: and(eq(llmChange.id, changeId), eq(llmChange.organizationId, organizationId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Change not found" });
  let live = await expireIfDue(row, now);
  if (live.status === "awaiting_login") live = await pollLogin(live, now);
  return changeView(live, now);
}

// ---- proposing ----

/**
 * Who pays for one agent's embeddings, given every credential it will answer with once a change
 * has landed. Null when nothing does, and null when a credential of its own pays out of its own
 * endpoint — then the descriptor travels on the proposal's `memory` field instead.
 *
 * **Every** live provider, not just the one being bound. An agent whose main model is the
 * organisation's own OpenAI key already searches by meaning through OpenClaw's own backend, and
 * adding a ChatGPT fallback to it must not write our block over that: it would move the index to
 * the `openai-compatible` adapter and rebuild it for the same vectors. Nor could the sweep undo
 * it — `memoryMatches(reported, null)` is true by design, so nothing would ever notice.
 *
 * The allow-list is the embedding model alone, never the chat models. This key's placeholder goes
 * into `memory.search.remote.apiKey` on the box, which the organisation's own people can read on
 * the Files page, and for an organisation that answers on its own provider the included chat
 * models were never offered. The credential's own wider allow-list still reaches the agents that
 * really do answer on it, through `refresh`.
 */
function embeddingsRefFor(included: IncludedEmbeddings, providers: LlmProvider[]): Record<string, unknown> | null {
  if (!included) return null;
  if (providers.some((p) => catalogEntry(p).memory)) return null;
  const wanted = wantedMemoryOf(
    providers.map((p) => ({ provider: p, state: "active" })),
    included,
  );
  if (!wanted) return null;
  return { credentialId: included.credentialId, memory: wanted, allowedModels: [...INCLUDED_EMBEDDING_MODEL_IDS] };
}

/** The providers an agent answers with right now (live bindings only). */
async function liveProvidersOf(vmId: string): Promise<LlmProvider[]> {
  const rows = await db
    .select({ provider: llmCredential.provider })
    .from(agentLlmBinding)
    .innerJoin(llmCredential, eq(llmCredential.id, agentLlmBinding.credentialId))
    .where(and(eq(agentLlmBinding.vmId, vmId), inArray(agentLlmBinding.state, [...MEMORY_LIVE_STATES]), inArray(llmCredential.state, [...MEMORY_LIVE_STATES])));
  return rows.map((r) => r.provider);
}

/**
 * The payer for each agent a proposal names, keyed by vmId, from the providers that agent will be
 * left answering with. `extra` is the credential this change gives them.
 *
 * Per agent and not once for the change, because one proposal can name agents whose other
 * bindings differ — a key rotation reaches every agent that holds it, and they are not all set up
 * the same way.
 */
async function embeddingsByAgent(organizationId: string, vmIds: string[], extra: LlmProvider): Promise<Map<string, Record<string, unknown> | null>> {
  const out = new Map<string, Record<string, unknown> | null>();
  if (!vmIds.length) return out;
  const included = await includedEmbeddingsFor(organizationId);
  for (const vmId of vmIds) {
    const providers = [extra, ...(await liveProvidersOf(vmId)).filter((p) => p !== extra)];
    out.set(vmId, embeddingsRefFor(included, providers));
  }
  return out;
}

/** The command payload every LLM change carries; the secret rides in the encrypted part. */
function proposalPayload(
  change: { id: string; kind: LlmChangeKind },
  cred: { id: string; provider: LlmProvider; kind: LlmCredentialKind | null; placeholder: string | null; hint: string | null; label: string | null },
  agents: Array<ReturnType<typeof agentRef>>,
  /** The provider this change pushes out of the slot, by name, for the confirmation message. */
  replaces: string | null = null,
  /**
   * Who pays for each named agent's embeddings once this change has landed, by vmId
   * (`embeddingsByAgent`). Per agent, because one proposal can name agents whose other bindings
   * differ. Left out entirely on a change that takes a credential away: the agents' remaining
   * bindings decide then, and the hourly sweep is what knows them.
   */
  embeddings: Map<string, Record<string, unknown> | null> | null = null,
): Record<string, unknown> {
  const entry = catalogEntry(cred.provider);
  return {
    changeId: change.id,
    kind: change.kind,
    credentialId: cred.id,
    provider: entry.openclawProvider,
    providerName: entry.name,
    credKind: cred.kind,
    placeholder: cred.placeholder,
    hint: cred.hint,
    label: cred.label,
    profileId: entry.authProfileId,
    swap: entry.swap,
    ...(cred.kind === "oauth" ? { oauth: { tokenEndpoint: CODEX_OAUTH.tokenUrl, clientId: CODEX_OAUTH.clientId } } : {}),
    ...(entry.included ? { providerBlock: entry.included.providerBlock, allowedModels: entry.included.allowedModels } : {}),
    ...(entry.memory ? { memory: entry.memory } : {}),
    ...(replaces ? { replaces } : {}),
    agents: embeddings ? agents.map((a) => ({ ...a, ...(embeddings.has(a.vmId) ? { embeddings: embeddings.get(a.vmId) } : {}) })) : agents,
  };
}

async function insertChange(
  organizationId: string,
  actor: Actor | null,
  input: { kind: LlmChangeKind; provider: LlmProvider; credentialId: string | null; vmId: string | null; summary: string; status?: LlmChangeStatus },
  now: Date,
): Promise<string> {
  const id = cuid();
  await db.insert(llmChange).values({
    id,
    organizationId,
    vmId: input.vmId,
    credentialId: input.credentialId,
    provider: input.provider,
    kind: input.kind,
    summary: input.summary,
    status: input.status ?? "queued",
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
  now: Date,
): Promise<void> {
  const command = await queueFirewallCommand({ organizationId, mitmVmId: boxId, action: "llm.propose", payload, secret, requestedByUserId: actor?.userId ?? null, now });
  await db.update(llmChange).set({ commandId: command.id, status: "queued" }).where(eq(llmChange.id, changeId));
  await emit({
    type: "llm.proposed",
    organizationId,
    actorUserId: actor?.userId,
    payload: { changeId, kind: payload.kind, provider: payload.provider, summary: (await db.query.llmChange.findFirst({ where: eq(llmChange.id, changeId), columns: { summary: true } }))?.summary, vmId: payload.agents && Array.isArray(payload.agents) && payload.agents.length === 1 ? (payload.agents[0] as { vmId: string }).vmId : null },
  });
}

/**
 * Agents a new org credential is applied to right away: every agent that has no provider yet gets
 * it as its main model. That happens when the credential becomes the org's default, and also when
 * it is the plan's included AI tokens — an agent with no model cannot answer at all, and the
 * included tokens are exactly what rescues it, whichever key the org prefers for new agents.
 *
 * Agents that already hold a binding are never moved, failed or not: their slot is theirs until
 * someone changes it on the agent's Model page.
 */
async function autoBindTargets(organizationId: string, credentialId: string, entry: LlmCatalogEntry, bindUnbound: boolean): Promise<Array<ReturnType<typeof agentRef>>> {
  if (!bindUnbound) return [];
  const model = entry.defaultModel;
  const agents = await listAgents(organizationId);
  const bound = await db.query.agentLlmBinding.findMany({
    where: and(eq(agentLlmBinding.organizationId, organizationId), ne(agentLlmBinding.state, "removed")),
    columns: { vmId: true },
  });
  const has = new Set(bound.map((b) => b.vmId));
  const targets = agents.filter((a) => !has.has(a.id));
  for (const a of targets) {
    await db
      .insert(agentLlmBinding)
      .values({ id: cuid(), organizationId, vmId: a.id, credentialId, model, role: "primary", state: "pending" })
      .onConflictDoUpdate({ target: [agentLlmBinding.vmId, agentLlmBinding.credentialId], set: { model, role: "primary", state: "pending", lastError: null } });
  }
  return targets.map((a) => agentRef(a, model, "primary", entry));
}

/** Agents currently using a credential (for a replace, they all get the new key). */
async function boundTargets(organizationId: string, credentialId: string, entry: LlmCatalogEntry): Promise<Array<ReturnType<typeof agentRef>>> {
  const rows = await db.query.agentLlmBinding.findMany({
    where: and(eq(agentLlmBinding.organizationId, organizationId), eq(agentLlmBinding.credentialId, credentialId), ne(agentLlmBinding.state, "removed")),
    with: { vm: { with: { config: { columns: { metadata: true } } } } },
  });
  return rows
    // A binding still waiting for its slot is left out: the box has no model of ours for it yet,
    // and guessing a slot here would tell the firewall to install it as the main model.
    .filter((r) => r.vm && r.vm.status !== "deleting" && r.role)
    .map((r) => agentRef({ id: r.vm.id, name: r.vm.name, domainSuffix: r.vm.domainSuffix, transportName: r.vm.transportName, displayName: (r.vm.config?.metadata as { displayName?: string } | null)?.displayName ?? null }, r.model, r.role!, entry));
}

/**
 * Hand a key to the firewall. The key goes into the command's encrypted part and is wiped when
 * the firewall picks the command up; the rows here keep a hint and the placeholder.
 */
export async function runAddCredential(organizationId: string, actor: Actor, input: AddCredentialInput, now: Date = new Date()): Promise<{ changeId: string }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const entry = catalogEntry(input.provider);
  if (!entry.kinds.includes(input.kind)) throw new ORPCError("BAD_REQUEST", { message: `${entry.name} does not take a ${input.kind === "token" ? "token" : "key"} here.` });
  const pattern = input.kind === "token" ? entry.tokenPattern : entry.keyPattern;
  if (pattern && !pattern.test(input.secret)) {
    throw new ORPCError("BAD_REQUEST", { message: input.kind === "token" ? "That doesn’t look like a setup token (it starts with sk-ant-oat01-)." : `That does not look like a ${entry.name} API key.` });
  }
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);

  const existing = await db.query.llmCredential.findFirst({ where: and(eq(llmCredential.organizationId, organizationId), eq(llmCredential.provider, input.provider)) });
  const live = !!existing && existing.state !== "removed";
  if (live && !input.replace) throw new ORPCError("CONFLICT", { message: `${entry.name} is already set up. Replace its key instead.` });
  if (!live && input.replace) throw new ORPCError("BAD_REQUEST", { message: `${entry.name} is not set up yet.` });
  return proposeCredential(organizationId, actor, box.id, { provider: input.provider, kind: input.kind, secret: input.secret, label: input.label ?? null, hint: keyHint(input.secret) }, now);
}

/**
 * Hand the org's included AI tokens key to the firewall (docs/features/included-ai-tokens.md).
 * Called by the control plane itself, never from a request: the key was just created at the
 * gateway and is not kept anywhere else. Goes through the same proposal as a pasted key, so a
 * firewall with an approved sender asks for a code.
 *
 * `firewallHolds` is what the firewall's own beat said. When it does not hold the credential (a
 * new firewall, a rebuilt one, a store that was lost) the proposal is an `add`, whatever the row
 * here says: a `replace` of something the firewall never had is a key rotation nobody can see
 * failing, and when it goes missing the row stays `active` and nothing ever asks again (T-109).
 */
export async function proposeIncludedCredential(
  organizationId: string,
  key: string,
  now: Date = new Date(),
  opts: { firewallHolds?: boolean } = {},
): Promise<{ changeId: string; credentialId: string }> {
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const r = await proposeCredential(
    organizationId,
    null,
    box.id,
    { provider: "controlclaw_included", kind: "api_key", secret: key, label: null, hint: "Included" },
    now,
    { firewallHolds: opts.firewallHolds ?? true },
  );
  const cred = await db.query.llmCredential.findFirst({ where: and(eq(llmCredential.organizationId, organizationId), eq(llmCredential.provider, "controlclaw_included")), columns: { id: true } });
  return { changeId: r.changeId, credentialId: cred!.id };
}

/** Take the included AI tokens off the firewall and every agent (the plan ended). No actor. */
export async function proposeIncludedRemoval(organizationId: string, now: Date = new Date()): Promise<{ changeId: string } | null> {
  const cred = await db.query.llmCredential.findFirst({ where: and(eq(llmCredential.organizationId, organizationId), eq(llmCredential.provider, "controlclaw_included")) });
  if (!cred || cred.state === "removed") return null;
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  return queueRemoval(organizationId, null, box.id, cred, now);
}

/** Store the credential row, pick its agents and queue `llm.propose` with the secret encrypted. */
async function proposeCredential(
  organizationId: string,
  actor: Actor | null,
  boxId: string,
  input: { provider: LlmProvider; kind: "api_key" | "token"; secret: string; label: string | null; hint: string },
  now: Date,
  /**
   * False when the firewall is known not to hold this credential although the row says it is
   * live: the change is then an `add`, to the agents that hold it and to those that have no model.
   */
  opts: { firewallHolds: boolean } = { firewallHolds: true },
): Promise<{ changeId: string }> {
  const entry = catalogEntry(input.provider);
  const existing = await db.query.llmCredential.findFirst({ where: and(eq(llmCredential.organizationId, organizationId), eq(llmCredential.provider, input.provider)) });
  const rowLive = !!existing && existing.state !== "removed";
  const live = rowLive && opts.firewallHolds;
  const kind: LlmChangeKind = live ? "replace" : "add";
  const hint = input.hint;
  const label = input.label ?? (live ? existing!.label : null);
  const placeholder = input.kind === "token" && entry.tokenPlaceholderPrefix ? mintPlaceholder(entry.tokenPlaceholderPrefix, 64) : mintPlaceholder(entry.placeholderPrefix);
  const others = await db.query.llmCredential.findMany({
    where: and(eq(llmCredential.organizationId, organizationId), ne(llmCredential.state, "removed"), ne(llmCredential.provider, input.provider)),
    columns: { id: true, isDefault: true, provider: true },
  });
  // The org's own first key takes over as the default from the included tokens (agents already
  // on those keep them until someone switches them); the included tokens never take it over.
  // A default the firewall lost stays the default while it is being put back.
  const becomesDefault =
    (!live && rowLive && existing!.isDefault) || (isForAgents(entry) && !live && !others.some((o) => o.isDefault && (isIncluded(input.provider) || !isIncluded(o.provider))));
  if (becomesDefault && !isIncluded(input.provider)) {
    await db
      .update(llmCredential)
      .set({ isDefault: false })
      .where(and(eq(llmCredential.organizationId, organizationId), eq(llmCredential.provider, "controlclaw_included")));
  }

  // The credential row: new → pending until applied; a replacement keeps its hint and placeholder
  // until the new key is in use (they travel in the command and land at settle time).
  const credentialId = existing?.id ?? cuid();
  if (!live) {
    await db
      .insert(llmCredential)
      .values({ id: credentialId, organizationId, provider: input.provider, kind: input.kind, label, hint, placeholder, state: "pending", isDefault: becomesDefault })
      .onConflictDoUpdate({
        target: [llmCredential.organizationId, llmCredential.provider],
        set: { kind: input.kind, label, hint, placeholder, state: "pending", isDefault: becomesDefault, lastError: null },
      });
  }

  const agents = live
    ? await boundTargets(organizationId, credentialId, entry)
    : await autoBindTargets(organizationId, credentialId, entry, becomesDefault || isIncluded(input.provider));
  if (!live && existing) {
    // The firewall lost it while agents still hold it: they are sent the new key with the add.
    // Also when the row is `removed` because an earlier add went missing: their bindings are
    // still live, and nothing else would ever send them the key again.
    const have = new Set(agents.map((a) => a.vmId));
    agents.push(...(await boundTargets(organizationId, credentialId, entry)).filter((a) => !have.has(a.vmId)));
  }
  const summary = summarizeChange(kind, input.provider, { credKind: input.kind, hint, label });
  const changeId = await insertChange(organizationId, actor, { kind, provider: input.provider, credentialId, vmId: null, summary }, now);
  const payload = proposalPayload(
    { id: changeId, kind },
    { id: credentialId, provider: input.provider, kind: input.kind, placeholder, hint, label },
    agents,
    null,
    await embeddingsByAgent(
      organizationId,
      agents.map((a) => a.vmId),
      input.provider,
    ),
  );
  const secret = input.kind === "token" ? { secret: { token: input.secret } } : { secret: { apiKey: input.secret } };
  await queueProposal(organizationId, boxId, changeId, payload, secret, actor, now);
  return { changeId };
}

export async function runRemoveCredential(organizationId: string, actor: Actor, credentialId: string, now: Date = new Date()): Promise<{ changeId: string }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const cred = await db.query.llmCredential.findFirst({ where: and(eq(llmCredential.id, credentialId), eq(llmCredential.organizationId, organizationId)) });
  if (!cred || cred.state === "removed") throw new ORPCError("NOT_FOUND", { message: "This provider isn’t set up." });
  if (isIncluded(cred.provider)) throw new ORPCError("BAD_REQUEST", { message: "The included AI tokens come with your plan. Take them off an agent instead." });
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  return queueRemoval(organizationId, actor, box.id, cred, now);
}

async function queueRemoval(organizationId: string, actor: Actor | null, boxId: string, cred: CredentialRow, now: Date): Promise<{ changeId: string }> {
  const agents = await boundTargets(organizationId, cred.id, catalogEntry(cred.provider));
  const summary = summarizeChange("remove", cred.provider, {});
  const changeId = await insertChange(organizationId, actor, { kind: "remove", provider: cred.provider, credentialId: cred.id, vmId: null, summary }, now);
  const payload = proposalPayload({ id: changeId, kind: "remove" }, { id: cred.id, provider: cred.provider, kind: cred.kind, placeholder: cred.placeholder, hint: cred.hint, label: cred.label }, agents);
  await queueProposal(organizationId, boxId, changeId, payload, undefined, actor, now);
  return { changeId };
}

/** Which credential new agents get. No firewall involved: it only affects agents created later. */
export async function runSetDefaultCredential(organizationId: string, actor: Actor, credentialId: string): Promise<{ ok: true }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const cred = await db.query.llmCredential.findFirst({ where: and(eq(llmCredential.id, credentialId), eq(llmCredential.organizationId, organizationId)) });
  if (!cred || cred.state === "removed") throw new ORPCError("NOT_FOUND", { message: "This provider isn’t set up." });
  if (!isForAgents(catalogEntry(cred.provider))) throw new ORPCError("BAD_REQUEST", { message: `${catalogEntry(cred.provider).name} is not used by agents.` });
  await db.update(llmCredential).set({ isDefault: false }).where(and(eq(llmCredential.organizationId, organizationId), ne(llmCredential.id, credentialId)));
  await db.update(llmCredential).set({ isDefault: true }).where(eq(llmCredential.id, credentialId));
  return { ok: true };
}

type SlotPlan = { move: { id: string; to: AgentLlmRole } | null; dropId: string | null };

/**
 * What else has to change for `credentialId` to hold `role` on this agent. Two slots, so at most
 * one other binding moves: it takes the slot this credential vacates, or the free one, and when
 * there is neither it is dropped. `rust/bins/mitm-agent/src/channels/llm/mod.rs` `setBinding` mirrors this.
 */
function planSlot(live: BindingRow[], credentialId: string, role: AgentLlmRole): SlotPlan {
  const other: AgentLlmRole = role === "primary" ? "secondary" : "primary";
  const rest = live.filter((b) => b.credentialId !== credentialId);
  const holder = rest.find((b) => b.role === role) ?? null;
  if (!holder) return { move: null, dropId: null };
  const otherTaken = rest.some((b) => b.id !== holder.id && b.role === other);
  return otherTaken ? { move: null, dropId: holder.id } : { move: { id: holder.id, to: other }, dropId: null };
}

/** The slots this plan leaves behind, so a change that would leave no main model can be refused. */
function rolesAfter(live: BindingRow[], credentialId: string, role: AgentLlmRole, plan: SlotPlan): AgentLlmRole[] {
  const rest = live.filter((b) => b.credentialId !== credentialId && b.id !== plan.dropId);
  return [role, ...rest.map((b) => (plan.move?.id === b.id ? plan.move.to : b.role)).filter((r): r is AgentLlmRole => !!r)];
}

/**
 * Move the slots. Only called once the firewall has applied the change, because until then the
 * boxes still answer with the old arrangement. The parking step matters: one slot per agent is a
 * unique index, so a binding lets go of its old slot before the displaced one takes it.
 *
 * The plan is made again here against the rows as they are now, not carried from the proposal:
 * one change at a time per organisation (`requireNoOpenChange`), so what it finds is what the
 * person confirmed, and where it is not, the rows the boxes have win.
 */
async function applySlot(vmId: string, credentialId: string, role: AgentLlmRole): Promise<void> {
  const live = await db.query.agentLlmBinding.findMany({ where: and(eq(agentLlmBinding.vmId, vmId), ne(agentLlmBinding.state, "removed")) });
  const mine = live.find((b) => b.credentialId === credentialId);
  if (!mine || mine.role === role) return;
  const plan = planSlot(live, credentialId, role);
  await db.transaction(async (tx) => {
    if (mine.role) await tx.update(agentLlmBinding).set({ role: null }).where(eq(agentLlmBinding.id, mine.id));
    if (plan.move) await tx.update(agentLlmBinding).set({ role: plan.move.to }).where(eq(agentLlmBinding.id, plan.move.id));
    if (plan.dropId) await tx.update(agentLlmBinding).set({ state: "removed", role: null }).where(eq(agentLlmBinding.id, plan.dropId));
    await tx.update(agentLlmBinding).set({ role }).where(eq(agentLlmBinding.id, mine.id));
  });
}

/**
 * Put one of the organisation's providers in one of an agent's two slots — the model it answers
 * with, or the one it falls back to — or change the model of a slot it already holds.
 *
 * Two slots means something has to give when the target one is taken. Whoever holds it takes the
 * slot this credential vacates (an explicit swap) or the free one (the old main model becomes the
 * fallback); with no free slot, the new provider replaces whoever holds the slot it is put in, and
 * the confirmation says which one it replaces. A change that
 * would leave the agent without a main model is refused too: it could then not answer at all.
 *
 * A change that moves another provider is written here only as the proposal; the rows move when
 * the firewall reports it applied (`applySlot`), so a cancelled or refused change leaves the
 * agent exactly as its boxes still have it.
 */
export async function runBindAgent(organizationId: string, actor: Actor | null, input: BindInput, now: Date = new Date()): Promise<{ changeId: string }> {
  if (actor && !canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const agent = await loadAgent(organizationId, input.vmId);
  const agentName = agent.displayName || agent.name;
  const cred = await db.query.llmCredential.findFirst({ where: and(eq(llmCredential.id, input.credentialId), eq(llmCredential.organizationId, organizationId)) });
  if (!cred || cred.state === "removed") throw new ORPCError("NOT_FOUND", { message: "This provider isn’t set up." });
  const entry = catalogEntry(cred.provider);
  if (!isForAgents(entry)) throw new ORPCError("BAD_REQUEST", { message: `${entry.name} is not used by agents.` });
  const model = input.model ?? entry.defaultModel;
  if (!model.startsWith(`${entry.openclawProvider}/`)) throw new ORPCError("BAD_REQUEST", { message: `Pick a ${entry.name} model.` });
  const role = input.role;
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);

  const live = await db.query.agentLlmBinding.findMany({ where: and(eq(agentLlmBinding.vmId, agent.id), ne(agentLlmBinding.state, "removed")) });
  const mine = live.find((b) => b.credentialId === cred.id) ?? null;
  // With both slots taken, the new provider replaces whoever holds the slot it is put in: a new
  // fallback replaces the fallback, a new main model replaces the main model. Refusing the second
  // one used to leave a person who only wanted to switch providers with no way to do it.
  const plan = planSlot(live, cred.id, role);
  if (!rolesAfter(live, cred.id, role, plan).includes("primary")) {
    throw new ORPCError("BAD_REQUEST", { message: `That would leave ${agentName} without a main model, so it could not answer. Set its main model first.` });
  }

  // The name of the provider this change pushes out, so the confirmation code says so too.
  const dropped = plan.dropId ? live.find((b) => b.id === plan.dropId)! : null;
  const droppedCred = dropped ? await db.query.llmCredential.findFirst({ where: eq(llmCredential.id, dropped.credentialId), columns: { provider: true } }) : null;
  const replaces = droppedCred ? catalogEntry(droppedCred.provider).name : null;

  // A move waits for the firewall; a slot that is free is taken right away, so the console shows
  // the new binding as pending instead of showing nothing at all.
  const moves = !!(plan.move || plan.dropId);
  const slot = moves ? (mine?.role ?? null) : role;
  const kind: LlmChangeKind = mine ? "set_model" : "bind";
  await db
    .insert(agentLlmBinding)
    // A binding of this credential that was removed earlier is the conflict target: it comes back.
    .values({ id: mine?.id ?? cuid(), organizationId, vmId: agent.id, credentialId: cred.id, model, role: slot, state: mine?.state ?? "pending" })
    .onConflictDoUpdate({ target: [agentLlmBinding.vmId, agentLlmBinding.credentialId], set: { model, role: slot, state: mine?.state ?? "pending", lastError: null } });

  const summary = summarizeChange(kind, cred.provider, { agentName, model, role, replaces });
  const changeId = await insertChange(organizationId, actor, { kind, provider: cred.provider, credentialId: cred.id, vmId: agent.id, summary }, now);
  const payload = proposalPayload(
    { id: changeId, kind },
    { id: cred.id, provider: cred.provider, kind: cred.kind, placeholder: cred.placeholder, hint: cred.hint, label: cred.label },
    [agentRef(agent, model, role, entry)],
    replaces,
    await embeddingsByAgent(organizationId, [agent.id], cred.provider),
  );
  await queueProposal(organizationId, box.id, changeId, payload, undefined, actor, now);
  return { changeId };
}

export async function runUnbindAgent(organizationId: string, actor: Actor, input: { vmId: string; credentialId: string }, now: Date = new Date()): Promise<{ changeId: string }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const agent = await loadAgent(organizationId, input.vmId);
  const binding = await db.query.agentLlmBinding.findFirst({ where: and(eq(agentLlmBinding.vmId, agent.id), eq(agentLlmBinding.credentialId, input.credentialId)) });
  const cred = await db.query.llmCredential.findFirst({ where: and(eq(llmCredential.id, input.credentialId), eq(llmCredential.organizationId, organizationId)) });
  if (!binding || binding.state === "removed" || !cred) throw new ORPCError("NOT_FOUND", { message: "This agent doesn’t use that provider." });
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const agentName = agent.displayName || agent.name;
  const summary = summarizeChange("unbind", cred.provider, { agentName });
  const changeId = await insertChange(organizationId, actor, { kind: "unbind", provider: cred.provider, credentialId: cred.id, vmId: agent.id, summary }, now);
  const payload = proposalPayload({ id: changeId, kind: "unbind" }, { id: cred.id, provider: cred.provider, kind: cred.kind, placeholder: cred.placeholder, hint: cred.hint, label: cred.label }, [agentRef(agent, binding.model, binding.role ?? "primary", catalogEntry(cred.provider))]);
  await queueProposal(organizationId, box.id, changeId, payload, undefined, actor, now);
  return { changeId };
}

// ---- ChatGPT device login ----

export async function runStartCodexLogin(organizationId: string, actor: Actor, now: Date = new Date()): Promise<LlmChangeView> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const existing = await db.query.llmCredential.findFirst({ where: and(eq(llmCredential.organizationId, organizationId), eq(llmCredential.provider, "openai_codex")) });
  const kind: LlmChangeKind = existing && existing.state !== "removed" ? "replace" : "add";
  let start;
  try {
    start = await startDeviceLogin(fetchForOpenAI);
  } catch (error) {
    throw new ORPCError("BAD_REQUEST", { message: (error as Error).message });
  }
  const changeId = await insertChange(
    organizationId,
    actor,
    { kind, provider: "openai_codex", credentialId: existing?.id ?? null, vmId: null, summary: summarizeChange(kind, "openai_codex", { credKind: "oauth", label: "ChatGPT account" }), status: "awaiting_login" },
    now,
  );
  await db
    .update(llmChange)
    .set({
      loginCiphertext: JSON.stringify(encryptSecret(start.deviceAuthId)),
      loginUserCode: start.userCode,
      loginVerifyUrl: start.verifyUrl,
      loginIntervalMs: start.intervalMs,
      loginLastPollAt: now,
    })
    .where(eq(llmChange.id, changeId));
  const row = (await db.query.llmChange.findFirst({ where: eq(llmChange.id, changeId) }))!;
  return changeView(row, now);
}

/**
 * Poll OpenAI once per interval while the console asks about an open login. When approved, the
 * tokens are exchanged, the account read out of them, and the credential handed to the firewall
 * like a pasted key.
 */
async function pollLogin(row: ChangeRow, now: Date): Promise<ChangeRow> {
  if (!row.loginCiphertext || !row.loginUserCode) return row;
  const interval = row.loginIntervalMs ?? 5_000;
  if (row.loginLastPollAt && now.getTime() - row.loginLastPollAt.getTime() < interval) return row;
  await db.update(llmChange).set({ loginLastPollAt: now }).where(eq(llmChange.id, row.id));

  let deviceAuthId: string;
  try {
    deviceAuthId = decryptSecret(JSON.parse(row.loginCiphertext) as EncryptedSecret);
  } catch {
    return failLogin(row, "The login state couldn’t be read. Start again.");
  }
  let poll;
  try {
    poll = await pollDeviceLogin(deviceAuthId, row.loginUserCode, fetchForOpenAI);
  } catch (error) {
    console.warn("[llm] device login poll failed", { changeId: row.id, error: (error as Error).message });
    return row;
  }
  if (poll.state === "pending") return row;
  if (poll.state === "failed") return failLogin(row, poll.message);

  let tokens;
  try {
    tokens = await exchangeDeviceCode(poll.authorizationCode, poll.codeVerifier, fetchForOpenAI, now.getTime());
  } catch (error) {
    return failLogin(row, (error as Error).message);
  }
  const account = decodeOpenAIAccount(tokens);
  if (!account.accountId) return failLogin(row, "OpenAI’s token had no ChatGPT account in it. Is this a ChatGPT (not API) account?");

  const box = await findOrgMitmBox(row.organizationId);
  if (!box) return failLogin(row, "Your firewall is gone. Start again once it is back.");
  const entry = catalogEntry("openai_codex");
  const existing = await db.query.llmCredential.findFirst({ where: and(eq(llmCredential.organizationId, row.organizationId), eq(llmCredential.provider, "openai_codex")) });
  const live = !!existing && existing.state !== "removed";
  const credentialId = existing?.id ?? cuid();
  const placeholder = codexPlaceholder(account.accountId, credentialId);
  const label = account.email ?? "ChatGPT account";
  const hint = account.planType ? `${account.email ?? "account"} (${account.planType})` : (account.email ?? null);
  const others = await db.query.llmCredential.findMany({
    where: and(eq(llmCredential.organizationId, row.organizationId), ne(llmCredential.state, "removed"), ne(llmCredential.provider, "openai_codex")),
    columns: { isDefault: true },
  });
  const becomesDefault = !live && !others.some((o) => o.isDefault);
  if (!live) {
    await db
      .insert(llmCredential)
      .values({ id: credentialId, organizationId: row.organizationId, provider: "openai_codex", kind: "oauth", label, hint, placeholder, state: "pending", isDefault: becomesDefault })
      .onConflictDoUpdate({
        target: [llmCredential.organizationId, llmCredential.provider],
        set: { kind: "oauth", label, hint, placeholder, state: "pending", isDefault: becomesDefault, lastError: null },
      });
  }
  const agents = live ? await boundTargets(row.organizationId, credentialId, entry) : await autoBindTargets(row.organizationId, credentialId, entry, becomesDefault);
  const summary = summarizeChange(row.kind, "openai_codex", { credKind: "oauth", label, hint });
  await db.update(llmChange).set({ credentialId, summary, loginCiphertext: null }).where(eq(llmChange.id, row.id));
  const payload = proposalPayload(
    { id: row.id, kind: row.kind },
    { id: credentialId, provider: "openai_codex", kind: "oauth", placeholder, hint, label },
    agents,
    null,
    await embeddingsByAgent(
      row.organizationId,
      agents.map((a) => a.vmId),
      "openai_codex",
    ),
  );
  const actor = row.requestedByUserId ? { userId: row.requestedByUserId, memberRole: "" } : null;
  await queueProposal(row.organizationId, box.id, row.id, payload, { secret: { oauth: { access: tokens.access, refresh: tokens.refresh, expires: tokens.expires, accountId: account.accountId, email: account.email } } }, actor, now);
  return (await db.query.llmChange.findFirst({ where: eq(llmChange.id, row.id) }))!;
}

async function failLogin(row: ChangeRow, error: string): Promise<ChangeRow> {
  await db.update(llmChange).set({ status: "failed", error, loginCiphertext: null }).where(eq(llmChange.id, row.id));
  const failed = { ...row, status: "failed" as const, error, loginCiphertext: null };
  await emit({ type: "llm.failed", organizationId: row.organizationId, actorUserId: row.requestedByUserId, payload: { changeId: row.id, kind: row.kind, provider: row.provider, summary: row.summary, error } });
  return failed;
}

// ---- confirm / cancel ----

export async function runConfirmLlmChange(organizationId: string, actor: Actor, changeId: string, code: string, now: Date = new Date()): Promise<{ ok: true }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const change = await db.query.llmChange.findFirst({ where: and(eq(llmChange.id, changeId), eq(llmChange.organizationId, organizationId)) });
  if (!change) throw new ORPCError("NOT_FOUND", { message: "Change not found" });
  if (change.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "This change isn’t waiting for a code." });
  if (change.expiresAt && change.expiresAt.getTime() < now.getTime()) {
    await expireIfDue(change, now);
    throw new ORPCError("BAD_REQUEST", { message: "The code expired. Start the change again." });
  }
  const box = await requireFirewall(organizationId, now);
  const open = await listOpenCommands(box.id, now);
  if (open.some((c) => c.action === "llm.confirm" && c.payload.changeId === changeId)) {
    throw new ORPCError("CONFLICT", { message: "The firewall is still checking the previous code." });
  }
  await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "llm.confirm", payload: { changeId }, secret: { code }, requestedByUserId: actor.userId, now });
  return { ok: true };
}

export async function runCancelLlmChange(organizationId: string, actor: Actor, changeId: string, now: Date = new Date()): Promise<{ ok: true }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const change = await db.query.llmChange.findFirst({ where: and(eq(llmChange.id, changeId), eq(llmChange.organizationId, organizationId)) });
  if (!change) throw new ORPCError("NOT_FOUND", { message: "Change not found" });
  if (!OPEN_STATUSES.includes(change.status)) return { ok: true };
  await db.update(llmChange).set({ status: "cancelled", loginCiphertext: null }).where(eq(llmChange.id, changeId));
  await settleRowsAfter(change, "cancelled", null, null);
  if (change.status !== "awaiting_login") {
    const box = await findOrgMitmBox(organizationId);
    if (box) await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "llm.cancel", payload: { changeId }, requestedByUserId: actor.userId, now });
  }
  await emit({ type: "llm.cancelled", organizationId, actorUserId: actor.userId, payload: { changeId, kind: change.kind, provider: change.provider, summary: change.summary, vmId: change.vmId } });
  return { ok: true };
}

// ---- boxes coming up ----

/**
 * Ask the firewall to re-apply everything it holds for an agent. Queued when an agent box
 * reports ready, so a re-provisioned box gets its providers back.
 *
 * The push also carries the memory-search descriptors (`catalogPushFor`). The firewall stores what
 * it is sent, so this is what gives search by meaning to an organisation whose credential was
 * handed over before memory search existed, and to an agent answering on a credential that cannot
 * pay for embeddings at all — no re-proposal and no confirmation code, because nothing about the
 * credential itself changes.
 *
 * An agent with no model at all is pushed to as well, when its organisation's included tokens pay
 * for embeddings: it still writes memory files and still searches them, and refusing the push
 * would have the hourly sweep ask for the same thing again for the life of the box. The push says
 * nothing about a model in that case, so nothing about the agent's model changes.
 *
 * `evenWithoutModel` is for the other direction — taking the block back off an agent that has no
 * model either (`pushAgentMemory`, when an allowance runs out). There is nothing to infer it from
 * here, and a firewall that holds nothing for the agent answers with an empty apply.
 */
export async function queueLlmPush(
  agent: Pick<VmRow, "id" | "name" | "domainSuffix" | "organizationId">,
  { evenWithoutModel = false }: { evenWithoutModel?: boolean } = {},
): Promise<boolean> {
  const bindings = await db.query.agentLlmBinding.findMany({
    where: and(eq(agentLlmBinding.vmId, agent.id), inArray(agentLlmBinding.state, ["active", "pending", "failed"])),
    columns: { credentialId: true, role: true, state: true },
  });
  const box = await findOrgMitmBox(agent.organizationId);
  if (!box) return false;
  const catalog = await catalogPushFor(agent.organizationId, bindings);
  if (!bindings.length && !catalog.embeddings && !evenWithoutModel) return false;
  const providerBlocks = await providerBlocksFor(bindings.map((b) => b.credentialId));
  await queueFirewallCommand({
    organizationId: agent.organizationId,
    mitmVmId: box.id,
    action: "llm.push",
    payload: {
      vmId: agent.id,
      name: agent.name,
      hostname: agentHostname(agent),
      ...(catalog.refresh ? { refresh: catalog.refresh } : {}),
      embeddings: catalog.embeddings,
      ...(providerBlocks.length ? { providerBlocks } : {}),
    },
  });
  return true;
}

/**
 * The current provider block of each of these credentials that has one (today only the included
 * tokens), for `providerBlocks` on a push. A firewall otherwise keeps the block it was given when
 * the credential was proposed; this is how one picks up a changed model list or the prompt-caching
 * switches. A firewall from before `llm_blocks` ignores the field.
 */
async function providerBlocksFor(credentialIds: string[]): Promise<Array<{ credentialId: string; providerBlock: unknown }>> {
  if (!credentialIds.length) return [];
  const creds = await db.query.llmCredential.findMany({ where: inArray(llmCredential.id, credentialIds), columns: { id: true, provider: true } });
  return creds.flatMap((c) => {
    const block = catalogEntry(c.provider).included?.providerBlock;
    return block ? [{ credentialId: c.id, providerBlock: block }] : [];
  });
}

/**
 * Settle memory search across one organisation's agents at once, now rather than at the next
 * sweep. Returns how many pushes were queued.
 *
 * This is the clear that `memoryMatches` deliberately will not chase. An allowance running out
 * flips every agent of the organisation from "searches by meaning" to "keyword only" with no
 * change to any credential, and the block has to come off the boxes: left on, every embedding
 * request goes to the gateway and comes back 402, and OpenClaw reports `memory_search`
 * unavailable — no recall at all, where keyword recall was the point of stopping. The sweep
 * cannot do it, because "nothing pays and the box has something set" is also what somebody's own
 * hand-written `memory.search` looks like, and chasing that would be an hourly push for ever.
 *
 * So it rides on the change that caused it, the way every other clear here does. The same call
 * covers the reset on the 1st, which puts search by meaning back within the minute instead of
 * within the hour.
 */
export async function pushAgentMemory(organizationId: string): Promise<number> {
  const agents = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), eq(vm.status, "running")),
    columns: { id: true, name: true, domainSuffix: true, transportName: true, organizationId: true },
  });
  let pushed = 0;
  for (const agent of agents) {
    // One box must never stop the rest, and an organisation is a handful of agents: no cap here,
    // unlike the fleet-wide sweep, because a straggler would keep a block nothing can spend.
    try {
      if (await queueLlmPush(agent, { evenWithoutModel: true })) pushed++;
    } catch (error) {
      console.error("[memory] could not queue a push", { vmId: agent.id, error });
    }
  }
  if (pushed) console.info("[memory] settling memory search across an organisation", { organizationId, pushed });
  return pushed;
}

/** A push result says the firewall holds a model for the agent and the box did not take it. */
function pushFailedOnBox(result: FirewallCommandResult | null): boolean {
  const failed = (result?.data as { failed?: unknown } | undefined)?.failed;
  return Array.isArray(failed) && failed.length > 0;
}

/**
 * The retry plan for each agent's model push (`llmPushRetryPlan`), from one read of the recent
 * `llm.push` commands. Agents with no recent push get `idle`.
 */
export async function llmPushRetryPlans(
  organizationId: string,
  vmIds: string[],
  now: Date = new Date(),
  windowMs: number = LLM_PUSH_RETRY_WINDOW_MS,
): Promise<Map<string, LlmPushRetryPlan>> {
  const plans = new Map<string, LlmPushRetryPlan>();
  if (!vmIds.length) return plans;
  const rows = await db
    .select({ vmId: sql<string>`${firewallCommand.payload}->>'vmId'`, status: firewallCommand.status, result: firewallCommand.result, createdAt: firewallCommand.createdAt, updatedAt: firewallCommand.updatedAt })
    .from(firewallCommand)
    .where(
      and(
        eq(firewallCommand.organizationId, organizationId),
        eq(firewallCommand.action, "llm.push"),
        gt(firewallCommand.createdAt, new Date(now.getTime() - Math.max(LLM_PUSH_HISTORY_MS, windowMs + 60 * 60_000))),
        inArray(sql<string>`${firewallCommand.payload}->>'vmId'`, vmIds),
      ),
    )
    .orderBy(desc(firewallCommand.createdAt));
  const byVm = new Map<string, LlmPushAttempt[]>();
  for (const r of rows) {
    const list = byVm.get(r.vmId) ?? [];
    list.push({ status: r.status, createdAt: r.createdAt, updatedAt: r.updatedAt ?? r.createdAt, boxFailed: pushFailedOnBox(r.result) });
    byVm.set(r.vmId, list);
  }
  for (const id of vmIds) plans.set(id, llmPushRetryPlan(byVm.get(id) ?? [], now, windowMs));
  return plans;
}

/**
 * Send an agent's model again when the box did not take it, on the firewall's beat.
 *
 * `/ready` queues one push when a box comes up, and on a new box it often lands before OpenClaw is
 * ready: the box does not answer inside the firewall's timeout and the binding goes `failed`. Real
 * case, 2026-09-27: the first organisation through the new onboarding sat on "No model yet" for
 * good. So a push that failed on the box is sent again, 30 s, 1 min, 2 min, … apart, for
 * `LLM_PUSH_RETRY_WINDOW_MS`. One push per beat per organisation: the firewall's queue is shared.
 *
 * Only `failed` bindings, and only after a push that the firewall answered with a box failure: a
 * binding the firewall refused is not something a push can fix (it would answer "nothing to
 * apply"), and `reconcileAgentBindings` owns that case.
 */
export async function retryFailedLlmPushes(box: Pick<VmRow, "organizationId">, now: Date = new Date()): Promise<boolean> {
  const organizationId = box.organizationId;
  const agents = await db
    .selectDistinct({ id: vm.id, name: vm.name, domainSuffix: vm.domainSuffix, transportName: vm.transportName, organizationId: vm.organizationId })
    .from(vm)
    .innerJoin(agentLlmBinding, eq(agentLlmBinding.vmId, vm.id))
    .where(and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), eq(vm.status, "running"), eq(agentLlmBinding.state, "failed")));
  if (!agents.length) return false;
  // A change in flight re-applies the agent's whole state when it lands; pushing under it would race.
  if (await hasOpenLlmChange(organizationId, now)) return false;
  const plans = await llmPushRetryPlans(organizationId, agents.map((a) => a.id), now);
  for (const agent of agents) {
    if (plans.get(agent.id)?.kind !== "due") continue;
    if (await queueLlmPush(agent)) return true;
  }
  return false;
}

/**
 * The catalog data to re-send with a push: what the credential the agent answers with is allowed
 * to do, and who pays for its memory-search embeddings.
 *
 * Two fields, because those are two different credentials as of OpenClaw 2026.9. `refresh` is the
 * answering credential's own descriptor and model allow-list. `embeddings` is the organisation's
 * included AI key, sent when it is what pays for this agent's embeddings — which is every agent
 * that cannot pay out of what it answers with (`wantedMemoryOf`). `memory.search.remote.apiKey`
 * on the box is separate from the chat credential, so the agent's model, its model list and its
 * auth profiles are all untouched by this.
 *
 * A descriptor and an allow-list always travel together, never one alone. A firewall set up
 * before memory search holds an allow-list without the embedding model in it, and a descriptor
 * landing on a box while the proxy still refuses that model is worse than sending nothing: an
 * explicit embedding provider that cannot be reached makes `memory_search` report unavailable
 * instead of ranking by keyword.
 *
 * Main model first, and only a credential that is live — the same states the sweep counts, so the
 * sweep and the push never disagree about what an agent should have.
 */
async function catalogPushFor(
  organizationId: string,
  bindings: Array<{ credentialId: string; role: AgentLlmRole | null; state: AgentLlmBindingState }>,
): Promise<{ refresh?: Record<string, unknown>; embeddings: Record<string, unknown> | null }> {
  const ordered = [...bindings].sort((a, b) => Number(b.role === "primary") - Number(a.role === "primary"));
  const live: Array<{ credentialId: string; provider: LlmProvider; state: string; entry: LlmCatalogEntry }> = [];
  for (const b of ordered) {
    // The binding's state too, not only the credential's. `queueLlmPush` re-applies `failed`
    // bindings on purpose — that is how a box gets its providers back — but a binding the box
    // never took is not a model the agent answers with, and `wantedMemoryOf` does not count it.
    // Shipping a descriptor for one would have the sweep and this push contradicting each other
    // every hour, for ever.
    if (!(MEMORY_LIVE_STATES as readonly string[]).includes(b.state)) continue;
    const cred = await db.query.llmCredential.findFirst({ where: eq(llmCredential.id, b.credentialId), columns: { provider: true, state: true } });
    if (!cred || !(MEMORY_LIVE_STATES as readonly string[]).includes(cred.state)) continue;
    live.push({ credentialId: b.credentialId, provider: cred.provider, state: b.state, entry: catalogEntry(cred.provider) });
  }
  const included = await includedEmbeddingsFor(organizationId);
  const wanted = wantedMemoryOf(live, included);
  // The credential that pays out of its own endpoint, wherever it sits. An agent whose main model
  // is its own OpenAI key and whose fallback is the included tokens still gets memory search, and
  // stopping at the main model would leave the sweep asking for it again every hour, for ever.
  const paying = live.find((c) => c.entry.memory);
  const chosen = paying ?? live[0];
  return {
    ...(chosen
      ? {
          refresh: {
            credentialId: chosen.credentialId,
            // Null rather than absent: a provider that has lost its embeddings endpoint must take
            // the block off the box, not keep the one the firewall happens to remember.
            memory: chosen.entry.memory ?? null,
            ...(chosen.entry.included ? { allowedModels: chosen.entry.included.allowedModels } : {}),
          },
        }
      : {}),
    // Only when the descriptor does *not* come from a binding: an agent answering on the included
    // tokens is already covered by `refresh` above, and saying it twice would have the firewall
    // remember an embeddings credential it would then have to be told to forget on the next bind.
    // Null, not absent, so a box keeps being told to let go of a key its organisation has lost.
    embeddings: wanted && !paying && included ? { credentialId: included.credentialId, memory: wanted, allowedModels: [...INCLUDED_EMBEDDING_MODEL_IDS] } : null,
  };
}

/** What the create-agent dialog says a new agent will answer with (`NewAgentModelView`). */
export async function runNewAgentModel(organizationId: string): Promise<NewAgentModelView> {
  const def = await db.query.llmCredential.findFirst({
    where: and(eq(llmCredential.organizationId, organizationId), eq(llmCredential.isDefault, true), eq(llmCredential.state, "active")),
    columns: { id: true, provider: true },
  });
  if (!def) return null;
  const entry = catalogEntry(def.provider);
  const [used, box] = await Promise.all([
    db.query.agentLlmBinding.findFirst({ where: and(eq(agentLlmBinding.credentialId, def.id), eq(agentLlmBinding.state, "active")), columns: { id: true } }),
    findOrgMitmBox(organizationId),
  ]);
  const firewall = !box ? "none" : isConsoleContainerFirewall(box) ? "container" : "other";
  return { providerName: entry.name, model: modelDisplayName(entry.defaultModel, def.provider), inUse: !!used, firewall };
}

/**
 * A new agent (no binding yet) gets the org's default provider as its main model: proposed to
 * the firewall like any change, so an org with an approved sender is asked for a code. Returns
 * true when a change was proposed.
 */
export async function ensureDefaultBinding(
  agent: Pick<VmRow, "id" | "organizationId">,
  now: Date = new Date(),
  opts: { retryRefused?: boolean; credentialId?: string } = {},
): Promise<boolean> {
  const def = await db.query.llmCredential.findFirst({
    where: and(
      eq(llmCredential.organizationId, agent.organizationId),
      opts.credentialId ? eq(llmCredential.id, opts.credentialId) : eq(llmCredential.isDefault, true),
      eq(llmCredential.state, "active"),
    ),
  });
  if (!def) return false;
  const live = await db.query.agentLlmBinding.findMany({ where: and(eq(agentLlmBinding.vmId, agent.id), ne(agentLlmBinding.state, "removed")), columns: { state: true, credentialId: true } });
  // `retryRefused` (the sweep only): a binding to this same credential that never took is not a
  // model, so it does not stand in the way of asking again.
  const blocking = opts.retryRefused ? live.filter((b) => !(b.state === "failed" && b.credentialId === def.id)) : live;
  if (blocking.length) return false;
  try {
    await runBindAgent(agent.organizationId, null, { vmId: agent.id, credentialId: def.id, role: "primary" }, now);
    return true;
  } catch (error) {
    console.warn("[llm] default binding not proposed", { vmId: agent.id, error: (error as Error).message });
    return false;
  }
}

/** How many agents the sweep is willing to look at on one heartbeat. */
const SWEEP_CANDIDATES_PER_BEAT = 5;

/**
 * Agents that came up with no model at all, put on the organisation's included AI tokens.
 *
 * `ensureDefaultBinding` runs once per box, at `/ready`. An agent that reported ready while the
 * included credential was still on its way to the firewall got nothing, and nothing ever asked
 * again. This runs on the firewall's beat, so the agent is bound within seconds of the credential
 * going active. Only the included tokens: an organisation running on its own keys decides for
 * itself what an agent answers with.
 */
export async function reconcileAgentBindings(box: Pick<VmRow, "organizationId">, now: Date = new Date()): Promise<void> {
  const organizationId = box.organizationId;
  // One indexed query, and for a healthy organisation it is the only one this hook runs.
  // `running` only: a box still provisioning gets its chance at `/ready`, and proposing for it
  // would push to a box that cannot take it. An agent whose only binding is a `failed` one to
  // the included tokens is a candidate too, and is narrowed further below: only a bind the
  // firewall REFUSED is asked again. One that applied and then failed on the box is left to `/ready` → `queueLlmPush`.
  const unbound = await db
    .select({ id: vm.id })
    .from(vm)
    .where(
      and(
        eq(vm.organizationId, organizationId),
        eq(vm.role, "openclaw"),
        eq(vm.status, "running"),
        notExists(
          db
            .select({ one: sql`1` })
            .from(agentLlmBinding)
            .where(
              and(
                eq(agentLlmBinding.vmId, vm.id),
                ne(agentLlmBinding.state, "removed"),
                // A `failed` binding to the included tokens does not count as a model.
                sql`not (${agentLlmBinding.state} = 'failed' and exists (select 1 from ${llmCredential} where ${llmCredential.id} = ${agentLlmBinding.credentialId} and ${llmCredential.provider} = 'controlclaw_included'))`,
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(vm.createdAt));
  if (!unbound.length) return;
  if (await hasOpenLlmChange(organizationId, now)) return; // one change at a time per organisation

  // Decision: only the included tokens are put back on. An organisation on its own keys whose
  // binding failed is fixed from the console, not by us guessing which key an agent should hold.
  // That includes an agent still holding a live binding to a credential the provider refused:
  // its binding is not `removed`, so the query above never sees it.
  //
  // The included tokens also stand in when there is no usable default at all: the org's own key
  // went with a firewall that was deleted, or was never there, and an agent with no model cannot
  // answer (T-109). An active default of the org's own is still left for the org to decide.
  const [def, inc] = await Promise.all([
    db.query.llmCredential.findFirst({
      where: and(eq(llmCredential.organizationId, organizationId), eq(llmCredential.isDefault, true), eq(llmCredential.state, "active")),
      columns: { id: true, provider: true },
    }),
    db.query.llmCredential.findFirst({
      where: and(eq(llmCredential.organizationId, organizationId), eq(llmCredential.provider, "controlclaw_included"), eq(llmCredential.state, "active")),
      columns: { id: true },
    }),
  ]);
  const target = def ? (isIncluded(def.provider) ? def.id : null) : (inc?.id ?? null);
  if (!target) return;
  // When the included key last reached the firewall. A bind it refused before that moment was
  // refused for want of the key, and is asked again now rather than ten minutes later.
  const landed = await db.query.llmChange.findFirst({
    where: and(eq(llmChange.credentialId, target), inArray(llmChange.kind, ["add", "replace"]), eq(llmChange.status, "applied")),
    orderBy: [desc(llmChange.createdAt)],
    columns: { updatedAt: true },
  });

  // One history read per agent, taken lazily so the walk stops at the first proposal. Reading
  // them all in one query under a shared row limit would be cheaper and wrong: the rows are not
  // handed out evenly, so a chatty agent can use the whole allowance and leave another agent's
  // history looking empty — and an empty history reads as "nobody ever asked", which is exactly
  // how a model somebody took off on purpose would get put back.
  //
  // At most a few agents a beat, starting at a rotating offset. A fixed window at the front of
  // the list would let agents blocked for good (unbound or cancelled on purpose) park there and
  // hide everyone behind them, whichever way the list was ordered; rotating means every agent
  // comes up within a few beats. The offset is read off the clock, so there is no state to keep
  // and nothing to invalidate, and an organisation with no more candidates than the cap — every
  // ordinary one — walks its whole list on every beat exactly as before.
  const window = Math.min(unbound.length, SWEEP_CANDIDATES_PER_BEAT);
  const offset = unbound.length > window ? Math.floor(now.getTime() / 1_000) % unbound.length : 0;
  for (let i = 0; i < window; i++) {
    const agent = unbound[(offset + i) % unbound.length];
    const history = await db.query.llmChange.findMany({
      where: eq(llmChange.vmId, agent.id),
      orderBy: [desc(llmChange.createdAt)],
      limit: LLM_REBIND_HISTORY_ROWS,
      columns: { kind: true, status: true, createdAt: true, requestedByUserId: true },
    });
    if (!shouldAutoBind(history, now, landed?.updatedAt ?? null)) continue;
    // An agent that still holds a `failed` binding is only asked again when the firewall refused
    // the bind itself. Real case, 2026-09-21: an agent behind a rebuilt firewall reported ready
    // before the firewall had its new included key, the bind came back "not set up on the
    // firewall", and nothing ever asked again. `shouldAutoBind` has just spaced and capped this
    // branch. A bind that applied and then failed on the box reads `applied` here, and asking
    // again on every beat would never stop.
    const holdsFailed = await db.query.agentLlmBinding.findFirst({ where: and(eq(agentLlmBinding.vmId, agent.id), eq(agentLlmBinding.state, "failed")), columns: { id: true } });
    const newest = history[0];
    const refused = !!newest && (newest.kind === "bind" || newest.kind === "set_model") && (newest.status === "failed" || newest.status === "expired");
    if (holdsFailed && !refused) continue;
    // The sweep never has to wait for a credential that is still on its way: while the included
    // credential is `pending` the `def` lookup above finds no active default and the whole sweep
    // returns, so the next beat — five seconds later — is the retry. That is what closes the
    // race `ensureDefaultBinding` alone loses, with no new state anywhere.
    if (await ensureDefaultBinding({ id: agent.id, organizationId }, now, { retryRefused: true, credentialId: target })) return; // one proposal per beat
  }
}

// ---- results from the firewall ----

/**
 * The rows after a change settles. `data` is the firewall's result data (`applied`, `failed`,
 * `mode`); `payload` the proposal that carried the change (the new hint, label and placeholder
 * of a replacement live there until it is applied).
 */
async function settleRowsAfter(change: ChangeRow, outcome: "applied" | "failed" | "cancelled" | "expired", data: Record<string, unknown> | null, payload: Record<string, unknown> | null) {
  const cred = change.credentialId ? await db.query.llmCredential.findFirst({ where: eq(llmCredential.id, change.credentialId) }) : null;
  const applied = new Set(Array.isArray(data?.applied) ? (data!.applied as string[]) : []);
  const perAgent = Array.isArray(data?.failed) ? (data!.failed as AgentPushFailure[]) : [];
  // A box that did not answer in time is not a box that refused: it may well have applied the
  // change after the firewall stopped waiting. Those bindings are held as `pending` and settled by
  // what the box reports next (`syncAgentLlmFromBox`), never failed and swept away here.
  const failed = new Map(perAgent.filter((f) => !isAgentTimeout(f)).map((f) => [f.vmId, f.error]));
  const unsure = new Set(perAgent.filter((f) => isAgentTimeout(f)).map((f) => f.vmId));
  const agents = Array.isArray(payload?.agents) ? (payload!.agents as Array<{ vmId: string }>).map((a) => a.vmId) : [];

  // A new key or model: what the provider refused before says nothing about it (docs/features/problems.md).
  if (outcome === "applied" && change.kind !== "add") {
    const oneAgent = change.kind === "bind" || change.kind === "unbind" || change.kind === "set_model";
    await clearModelProblems(change.organizationId, oneAgent ? change.vmId : null).catch((error) => console.error("[problems] could not clear model problems", error));
  }

  if (cred) {
    const set: Partial<typeof llmCredential.$inferInsert> = {};
    if (outcome === "applied") {
      if (change.kind === "remove") {
        set.state = "removed";
        set.isDefault = false;
        set.hint = null;
        set.placeholder = null;
      } else if (change.kind === "add" || change.kind === "replace") {
        set.state = "active";
        set.lastError = null;
        if (data?.mode === "placeholder" || data?.mode === "plain") set.mode = data.mode;
        if (change.kind === "replace") {
          if (typeof payload?.hint === "string") set.hint = payload.hint;
          if (typeof payload?.label === "string" && payload.label) set.label = payload.label;
          if (typeof payload?.placeholder === "string") set.placeholder = payload.placeholder;
        }
      }
    } else if (outcome === "failed") {
      if (change.kind === "add") {
        set.state = "failed";
        set.lastError = change.error ?? "The firewall couldn’t apply this change";
        set.isDefault = false;
      } else if (change.kind === "replace") set.lastError = change.error ?? "The new key wasn’t applied";
    } else if (cred.state === "pending" && change.kind === "add") {
      set.state = "removed"; // never applied: leave nothing half set up
      set.isDefault = false;
    }
    if (Object.keys(set).length) await db.update(llmCredential).set(set).where(eq(llmCredential.id, cred.id));
    if ((set.state === "removed" || set.state === "failed") && cred.isDefault) await promoteDefault(cred.organizationId);
    // A key that was reconnected after the provider refused it wants its default back. Only a
    // credential that was actually `failed`: an ordinary key rotation is not a revival, and
    // taking the flag on one would quietly undo a default somebody set on purpose.
    if (outcome === "applied" && change.kind === "replace" && cred.state === "failed") await adoptDefaultAfterRevival(cred);
    // The included key going live is what starts paying for every agent's memory-search
    // embeddings, and for an organisation that answers on its own provider no agent is bound to
    // it — so nothing else here would tell the boxes. Without this they wait for the hourly sweep.
    if (outcome === "applied" && (change.kind === "add" || change.kind === "replace") && isIncluded(cred.provider)) {
      await pushAgentMemory(cred.organizationId).catch((error) => console.error("[llm] memory search not settled after the included key landed", { organizationId: cred.organizationId, error }));
    }
  }

  // Bindings touched by this change. A cancelled or expired change carries no payload, but an
  // agent-level change names its agent on the row, and its pending binding has to settle too.
  const touched =
    change.kind === "remove" && cred
      ? (await db.query.agentLlmBinding.findMany({ where: eq(agentLlmBinding.credentialId, cred.id), columns: { vmId: true } })).map((b) => b.vmId)
      : agents.length
        ? agents
        : change.vmId
          ? [change.vmId]
          : [];
  for (const vmId of touched) {
    if (!change.credentialId) continue;
    const where = and(eq(agentLlmBinding.vmId, vmId), eq(agentLlmBinding.credentialId, change.credentialId));
    if (outcome === "applied") {
      if (change.kind === "remove" || change.kind === "unbind") await db.update(agentLlmBinding).set({ state: "removed", role: null }).where(where);
      else if (failed.has(vmId)) await db.update(agentLlmBinding).set({ state: "failed", lastError: failed.get(vmId) ?? "not applied" }).where(where);
      else if (unsure.has(vmId)) await db.update(agentLlmBinding).set({ state: "pending", lastError: null }).where(where);
      else if (applied.has(vmId) || applied.size === 0) await db.update(agentLlmBinding).set({ state: "active", lastError: null }).where(where);
      // The slots move now that the boxes have the change (runBindAgent left them as they were).
      // Also when the box did not answer in time: the firewall holds the new arrangement and every
      // later push sends it, so the rows follow the firewall and the box's next report confirms it.
      if ((change.kind === "bind" || change.kind === "set_model") && !failed.has(vmId)) {
        const ref = (Array.isArray(payload?.agents) ? (payload!.agents as Array<{ vmId: string; role?: string }>) : []).find((a) => a.vmId === vmId);
        if (ref) await applySlot(vmId, change.credentialId, ref.role === "secondary" ? "secondary" : "primary");
      }
    } else if (outcome === "failed") {
      if (change.kind === "bind" || change.kind === "add") await db.update(agentLlmBinding).set({ state: "failed", lastError: change.error ?? "not applied" }).where(where);
    } else if (change.kind === "bind" || change.kind === "add") {
      await db.update(agentLlmBinding).set({ state: "removed", role: null }).where(and(where, eq(agentLlmBinding.state, "pending")));
    }
    // A binding that was waiting for a slot and did not get one holds nothing, and no card can
    // show it: it goes, rather than sitting live and invisible while still counting as used.
    await db
      .update(agentLlmBinding)
      .set({ state: "removed" })
      .where(and(where, isNull(agentLlmBinding.role), ne(agentLlmBinding.state, "removed")));
    await promoteFallback(vmId);
  }
}

/**
 * An agent left with a fallback and no main model answers with nothing, so the fallback moves up.
 * Runs after a binding is removed, or after a change that would have filled the main slot was
 * refused and rolled back.
 */
async function promoteFallback(vmId: string): Promise<void> {
  const live = await db.query.agentLlmBinding.findMany({
    where: and(eq(agentLlmBinding.vmId, vmId), ne(agentLlmBinding.state, "removed")),
    columns: { id: true, role: true },
  });
  if (live.some((b) => b.role === "primary")) return;
  const fallback = live.find((b) => b.role === "secondary");
  if (fallback) await db.update(agentLlmBinding).set({ role: "primary" }).where(eq(agentLlmBinding.id, fallback.id));
}

/**
 * A key of the organisation's own, back in service, takes the default back from the included
 * tokens.
 *
 * `proposeCredential` settles this for a key that is new, but a key that died and was reconnected
 * goes down the `replace` path, which leaves the flag alone. Since a refused credential now loses
 * the flag (`onLlmRefreshReport`), without this the organisation would silently stay on the
 * included tokens for every agent it created afterwards, having just fixed its own key.
 *
 * Only when nothing of the organisation's own holds the flag: a second own key never steals it.
 */
async function adoptDefaultAfterRevival(cred: CredentialRow): Promise<void> {
  if (cred.isDefault || isIncluded(cred.provider) || !isForAgents(catalogEntry(cred.provider))) return;
  const others = await db.query.llmCredential.findMany({
    where: and(eq(llmCredential.organizationId, cred.organizationId), ne(llmCredential.state, "removed"), ne(llmCredential.id, cred.id)),
    columns: { isDefault: true, provider: true },
  });
  if (others.some((o) => o.isDefault && !isIncluded(o.provider))) return;
  await db
    .update(llmCredential)
    .set({ isDefault: false })
    .where(and(eq(llmCredential.organizationId, cred.organizationId), eq(llmCredential.provider, "controlclaw_included")));
  await db.update(llmCredential).set({ isDefault: true }).where(eq(llmCredential.id, cred.id));
}

async function promoteDefault(organizationId: string) {
  const next = await db.query.llmCredential.findFirst({
    where: and(eq(llmCredential.organizationId, organizationId), eq(llmCredential.state, "active"), ne(llmCredential.provider, "vercel_gateway")),
    // The org's own keys first; the included tokens are the default only when there is nothing else.
    orderBy: [sql`${llmCredential.provider} = 'controlclaw_included'`, asc(llmCredential.createdAt)],
  });
  if (next) await db.update(llmCredential).set({ isDefault: true }).where(eq(llmCredential.id, next.id));
}

type AgentPushFailure = { vmId: string; error: string; timedOut?: boolean; refused?: boolean };

/** Changes that touch one agent's slots and nothing else: a refusal there means nothing happened. */
const ONE_AGENT_KINDS = new Set<LlmChangeKind>(["bind", "set_model", "unbind"]);

/** The agents in a result whose box refused, leaving out the ones that only timed out. */
function refusedByBox(data: Record<string, unknown>): AgentPushFailure[] {
  return (Array.isArray(data.failed) ? (data.failed as AgentPushFailure[]) : []).filter((f) => !isAgentTimeout(f));
}

// ---- the box's own report ----

/** Error on a binding the box still did not show once `LLM_CONFIRM_GRACE_MS` had passed. */
const NOT_TAKEN_ERROR = "The agent hasn’t switched to this model yet.";

/**
 * Settle an agent's bindings against what its box just reported (`planBoxSync` has the rules).
 * Called wherever the box's model is read: the agent's Model page, the firewall beat while a
 * binding is being confirmed, and the hourly memory sweep. Returns true when a row changed.
 *
 * Never while a change that could touch this agent is open: that change moves the rows itself
 * when it lands, and the box may be halfway through applying it. Nor when a change settled after
 * `readSince`, the moment the caller started reading the box: that report predates the change, and
 * acting on it would put the old model back in the rows.
 */
export async function syncAgentLlmFromBox(agent: Pick<VmRow, "id" | "name" | "domainSuffix" | "organizationId">, report: BoxModelReport, now: Date = new Date(), readSince: Date = now): Promise<boolean> {
  const organizationId = agent.organizationId;
  const open = await openChange(organizationId, now);
  if (open && (open.vmId === null || open.vmId === agent.id)) return false;
  const [bindings, credentials, lastChange, plans] = await Promise.all([
    db.query.agentLlmBinding.findMany({ where: and(eq(agentLlmBinding.vmId, agent.id), ne(agentLlmBinding.state, "removed")) }),
    db.query.llmCredential.findMany({ where: and(eq(llmCredential.organizationId, organizationId), ne(llmCredential.state, "removed")), columns: { id: true, provider: true, state: true } }),
    // When the last change that could have touched this agent settled: its own, or an org-wide one.
    db.query.llmChange.findFirst({
      where: and(eq(llmChange.organizationId, organizationId), sql`(${llmChange.vmId} = ${agent.id} or ${llmChange.vmId} is null)`),
      orderBy: [desc(llmChange.updatedAt)],
      columns: { updatedAt: true },
    }),
    llmPushRetryPlans(organizationId, [agent.id], now),
  ]);
  if (lastChange && lastChange.updatedAt.getTime() > readSince.getTime()) return false;
  const plan = planBoxSync({
    report,
    bindings,
    credentials,
    settledAt: lastChange?.updatedAt ?? null,
    retrying: llmPushRetrying(plans.get(agent.id) ?? { kind: "idle" }),
    now,
  });
  if (plan.kind === "none" || plan.kind === "wait") return false;

  if (plan.kind === "not_taken") {
    // The box did not take it. The firewall still holds it, so sending it again is the fix, and
    // the push retry (`retryFailedLlmPushes`) takes it from there, saying "Applying model…" meanwhile.
    await db.update(agentLlmBinding).set({ state: "failed", lastError: NOT_TAKEN_ERROR }).where(and(inArray(agentLlmBinding.id, plan.bindingIds), eq(agentLlmBinding.state, "pending")));
    await queueLlmPush(agent);
    return true;
  }

  const { primary, secondary, drop } = plan;
  await db.transaction(async (tx) => {
    // One slot per agent is a unique index: everything lets go of its slot before anything takes one.
    await tx.update(agentLlmBinding).set({ role: null }).where(and(eq(agentLlmBinding.vmId, agent.id), ne(agentLlmBinding.state, "removed")));
    if (drop.length) await tx.update(agentLlmBinding).set({ state: "removed" }).where(inArray(agentLlmBinding.id, drop));
    const hold = async (slot: { credentialId: string; model: string }, role: AgentLlmRole, confirmed: boolean) => {
      const set = confirmed ? { model: slot.model, role, state: "active" as const, lastError: null } : { role };
      await tx
        .insert(agentLlmBinding)
        // A binding of this credential that was swept away earlier is the conflict target: it comes back.
        .values({ id: cuid(), organizationId, vmId: agent.id, credentialId: slot.credentialId, model: slot.model, role, state: "active" })
        .onConflictDoUpdate({ target: [agentLlmBinding.vmId, agentLlmBinding.credentialId], set });
    };
    await hold(primary, "primary", true);
    if (secondary) await hold(secondary, "secondary", secondary.onBox);
  });
  if (plan.moved) {
    const name = (s: { credentialId: string; model: string }) => {
      const provider = credentials.find((c) => c.id === s.credentialId)!.provider;
      return `${catalogEntry(provider).name} ${modelDisplayName(s.model, provider)}`;
    };
    await emit({
      type: "llm.synced",
      organizationId,
      payload: {
        vmId: agent.id,
        summary: `The agent is running ${name(primary)}${secondary?.onBox ? `, falling back to ${name(secondary)}` : ""}. The console now shows the same.`,
      },
    });
  }
  return true;
}

/**
 * On the firewall beat: read the box of one agent whose binding is waiting to be confirmed (a push
 * it did not answer in time), so the console settles within seconds instead of waiting for
 * somebody to open the agent's Model page. At most one read per beat, and per agent at most every
 * `LLM_CONFIRM_READ_EVERY_MS`. A box that cannot be read is judged when the grace period ends.
 */
export async function confirmPendingBindings(box: Pick<VmRow, "organizationId">, now: Date = new Date()): Promise<void> {
  const organizationId = box.organizationId;
  const rows = await db
    .select({ id: vm.id, name: vm.name, domainSuffix: vm.domainSuffix, transportName: vm.transportName, organizationId: vm.organizationId, saasPrivateKey: vm.saasPrivateKey, boxStatus: agentLlmBinding.boxStatus })
    .from(vm)
    .innerJoin(agentLlmBinding, eq(agentLlmBinding.vmId, vm.id))
    .where(and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), eq(vm.status, "running"), eq(agentLlmBinding.state, "pending")))
    .orderBy(asc(vm.createdAt));
  if (!rows.length) return;
  const open = await openChange(organizationId, now);
  if (open?.vmId === null) return;
  for (const agent of rows) {
    if (open && open.vmId === agent.id) continue;
    // Spaced by the last attempt, not the last success: a box that is down would otherwise be read
    // on every beat and keep every other agent of the organisation waiting behind it.
    const last = Math.max(...[agent.boxStatus?.at, agent.boxStatus?.triedAt].map((t) => (t ? new Date(t).getTime() : 0)));
    if (now.getTime() - last < LLM_CONFIRM_READ_EVERY_MS) continue;
    const readSince = new Date();
    const where = and(eq(agentLlmBinding.vmId, agent.id), ne(agentLlmBinding.state, "removed"));
    let report: BoxModelReport | null = null;
    try {
      const s = await getVmLlmStatus(agent);
      report = s.model;
      const boxStatus: AgentLlmBoxStatus = { primary: s.model.primary, fallbacks: s.model.fallbacks, providers: s.providers, memory: agent.boxStatus?.memory ?? null, at: now.toISOString(), triedAt: now.toISOString() };
      await db.update(agentLlmBinding).set({ boxStatus }).where(where);
    } catch (error) {
      console.warn("[llm] confirm read failed", { vmId: agent.id, error: (error as Error).message });
      const prev: AgentLlmBoxStatus = agent.boxStatus ?? { primary: null, fallbacks: [], providers: [], memory: null, at: new Date(0).toISOString() };
      await db.update(agentLlmBinding).set({ boxStatus: { ...prev, triedAt: now.toISOString() } }).where(where);
    }
    // A box that could not be read counts as showing nothing: past the grace period, that is "not
    // taken", and the push that follows has its own retries.
    await syncAgentLlmFromBox(agent, report ?? { primary: null, fallbacks: [] }, now, readSince);
    return;
  }
}

/** An `llm.*` command settled on the firewall's heartbeat. Called by `recordFirewallHeartbeat`. */
export async function onLlmCommandResult(box: VmRow, row: FirewallCommandRow): Promise<void> {
  const result = row.result;
  const data = (result?.data ?? {}) as Record<string, unknown>;
  const status = result?.status ?? (result?.ok ? "applied" : "failed");

  // Applied before the command was settled (`onLlmCheckLanding`).
  if (row.action === "llm.check") return;

  if (row.action === "llm.push") {
    const vmId = typeof row.payload.vmId === "string" ? row.payload.vmId : null;
    if (!vmId) return;
    // The brain's key push (app/(brain)/lib/brain-llm.server.ts) rides this action but is not an
    // agent's model: no bindings to fail, no retry plan, and nothing for the Activity page to say
    // about "applying the model to the agent". A failure is logged, and `retryFailedBrainPushes`
    // sends it again on the firewall's beat (brain-llm.server.ts).
    const target = await db.query.vm.findFirst({ where: eq(vm.id, vmId), columns: { role: true } });
    if (target?.role === "gbrain") {
      if (!result?.ok) console.error("[brain] key push not applied", { vmId, error: result?.message ?? null });
      return;
    }
    const failed = Array.isArray(data.failed) ? (data.failed as Array<{ vmId: string; error: string }>) : [];
    const where = and(eq(agentLlmBinding.vmId, vmId), ne(agentLlmBinding.state, "removed"));
    if (result?.ok && failed.length === 0) {
      const wasFailing = await db.query.agentLlmBinding.findFirst({ where: and(where, eq(agentLlmBinding.state, "failed")), columns: { id: true } });
      await db.update(agentLlmBinding).set({ state: "active", lastError: null }).where(where);
      // Only after a failure: an ordinary push on every boot is not news.
      if (wasFailing) await emit({ type: "llm.applied", organizationId: box.organizationId, payload: { vmId, kind: "push", summary: "Model applied once the agent answered", tofu: true } });
    } else {
      const error = failed[0]?.error ?? result?.message ?? "not applied";
      await db.update(agentLlmBinding).set({ state: "failed", lastError: error }).where(where);
      // `retryFailedLlmPushes` sends it again for a while, and the console says "Applying model…"
      // meanwhile. Only the attempt after which nothing more will be tried goes on the Activity page:
      // a line per retry would read as a string of failures while the box is simply starting.
      const plan = (await llmPushRetryPlans(box.organizationId, [vmId])).get(vmId);
      if (!plan || !llmPushRetrying(plan)) {
        await emit({ type: "llm.failed", organizationId: box.organizationId, payload: { vmId, kind: "push", summary: "Applying the model to the agent", error } });
      }
    }
    return;
  }

  const changeId = typeof row.payload.changeId === "string" ? row.payload.changeId : null;
  if (!changeId) return;
  const change = await db.query.llmChange.findFirst({ where: eq(llmChange.id, changeId) });
  if (!change || !OPEN_STATUSES.includes(change.status)) return;

  const summary = typeof data.summary === "string" && data.summary ? data.summary : change.summary;
  const set: Partial<typeof llmChange.$inferInsert> = { summary };
  let outcome: "applied" | "failed" | "expired" | "cancelled" | null = null;
  switch (status) {
    case "applied": {
      // One agent's change, and that agent answered no: OpenClaw refused it, the box runs what it
      // ran before, and the firewall has gone back to that too (`rollBack` in
      // rust/bins/mitm-agent/src/channels/llm/mod.rs). So it did not happen. Production, 2026-10-08: a refused
      // "Remove fallback" was recorded as applied, and the fallback was back after a refresh.
      const refusal = ONE_AGENT_KINDS.has(change.kind) ? refusedByBox(data).find(isAgentRefusal) : undefined;
      if (refusal) {
        console.warn("[llm] the agent refused the change", { changeId: change.id, vmId: refusal.vmId, error: refusal.error });
        set.status = "failed";
        set.error = boxErrorMessage(refusal.error) ?? "The agent didn’t take this change.";
        outcome = "failed";
        break;
      }
      set.status = "applied";
      set.tofu = data.tofu === true;
      // A new agent's first model on a credential already in use: the firewall applied it with no
      // code (T-103). Only a bind can come back this way, and only from a firewall that checked.
      if (data.newAgent === true && change.kind === "bind") set.sentVia = NEW_AGENT_SENT_VIA;
      // Applied by the firewall, but an agent box may still have refused it: the history line is
      // the only place that says so once the binding is gone.
      // A box that only timed out is being confirmed, not failed (`settleRowsAfter`).
      const perAgent = refusedByBox(data).map((f) => f.error);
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
      set.error = CODE_EXPIRED;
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
  await db.update(llmChange).set(set).where(eq(llmChange.id, change.id));
  if (!outcome) return;

  const settled = { ...change, ...set } as ChangeRow;
  const proposal =
    row.action === "llm.propose" || !change.commandId
      ? row
      : await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, change.commandId), columns: { payload: true } });
  await settleRowsAfter(settled, outcome, data, proposal?.payload ?? row.payload);
  if (outcome === "applied" || outcome === "failed") {
    const failedAgents = refusedByBox(data);
    await emit({
      type: outcome === "applied" ? "llm.applied" : "llm.failed",
      organizationId: box.organizationId,
      actorUserId: change.requestedByUserId,
      payload: {
        changeId: change.id,
        vmId: change.vmId,
        kind: change.kind,
        provider: change.provider,
        summary,
        sentVia: set.sentVia === NEW_AGENT_SENT_VIA ? null : (set.sentVia ?? change.sentVia),
        tofu: set.tofu ?? false,
        newAgent: set.sentVia === NEW_AGENT_SENT_VIA,
        error: set.error ?? (failedAgents.length ? failedAgents.map((f) => f.error).join("; ") : null),
      },
    });
    // The firewall holds the model now and a box did not take it. Send it again as a push, so the
    // retry loop that already covers `/ready` (`retryFailedLlmPushes`) takes over from here: it only
    // follows a failed `llm.push`, and without one this agent would stay on "No model yet". Real
    // case, T-103: a new agent's first model applies the moment it reports ready, which can be
    // before its HTTPS certificate exists, so the box is unreachable for that one push.
    if (outcome === "applied" && (change.kind === "bind" || change.kind === "set_model")) {
      for (const f of failedAgents) {
        const agent = await db.query.vm.findFirst({ where: and(eq(vm.id, f.vmId), eq(vm.organizationId, box.organizationId), eq(vm.status, "running")), columns: { id: true, name: true, domainSuffix: true, transportName: true, organizationId: true } });
        if (agent) await queueLlmPush(agent).catch((error) => console.error("[llm] could not queue a push after a failed apply", { vmId: f.vmId, error }));
      }
    }
  }
}

/**
 * What the firewall reported on its own about one credential (`command_id` =
 * `llm.refresh:<credentialId>`): a refresh it could not make, or its own check of the credential
 * (rust `channels/llm/verify.rs`) the provider refused (`ok` false, the words to show in
 * `message`), or a credential that works again (`ok` true, from a firewall with the check).
 */
export async function onLlmRefreshReport(box: VmRow, result: FirewallCommandResult & { command_id: string }): Promise<void> {
  const credentialId = result.command_id.slice("llm.refresh:".length);
  const cred = await db.query.llmCredential.findFirst({ where: and(eq(llmCredential.id, credentialId), eq(llmCredential.organizationId, box.organizationId)) });
  if (!cred) return;
  if (result.ok) return reviveCredential(cred, "report");
  await markCredentialFailed(cred, result.message || "The token couldn’t be refreshed. Connect the account again.");
}

/** "ChatGPT sign-in", "OpenAI key": what the Activity page names a credential by. */
function credentialName(cred: { provider: LlmProvider; kind: string }): string {
  const name = catalogEntry(cred.provider).name;
  return cred.kind === "api_key" ? `${name} key` : `${name} sign-in`;
}

/**
 * A credential the firewall says needs a new sign-in or key: failed, with `error` on its card, and
 * its problem opened now rather than on the next sweep. Only an active one: a change in flight
 * settles its own row, and one already failed is not reported twice.
 */
async function markCredentialFailed(cred: typeof llmCredential.$inferSelect, error: string): Promise<void> {
  if (cred.state !== "active") return;
  // The default flag goes with it, exactly as `settleRowsAfter` does for a key the firewall
  // refused. A credential that is `failed` is not a provider any more — `hasOwnAgentProvider`
  // says so, and the organisation is offered the included AI tokens on the next beat. Leaving
  // the flag on a dead credential would have that key created and then bound to nothing, since
  // both binding paths want a default that is `active`.
  const updated = await db
    .update(llmCredential)
    .set({ state: "failed", lastError: error, isDefault: false })
    .where(and(eq(llmCredential.id, cred.id), eq(llmCredential.state, "active")))
    .returning({ id: llmCredential.id });
  if (!updated.length) return;
  if (cred.isDefault) await promoteDefault(cred.organizationId);
  const summary = `${credentialName(cred)} stopped working`;
  await emit({ type: "llm.failed", organizationId: cred.organizationId, payload: { provider: cred.provider, kind: "refresh", summary, error } });
  await sweepOrg(cred.organizationId).catch((error) => console.error("[llm] problems sweep after a failure failed", { error }));
}

/**
 * The beat's inventory says which credentials need a new sign-in or key (`failed`, on every beat).
 * A report the console missed (a beat lost on the way, a console deploy) is then not the only word
 * of it. Firewalls from before the check send no `failed`, and nothing is read from them.
 */
export async function reconcileLlmHealth(box: VmRow, held: Array<{ id: string; failed?: boolean }> | undefined): Promise<number> {
  const failed = (held ?? []).filter((c) => c.failed === true).map((c) => c.id);
  if (!failed.length || box.status !== "running") return 0;
  // Only the organization's current firewall speaks for its credentials.
  if ((await findOrgMitmBox(box.organizationId))?.id !== box.id) return 0;
  const rows = await db.query.llmCredential.findMany({ where: and(eq(llmCredential.organizationId, box.organizationId), eq(llmCredential.state, "active"), inArray(llmCredential.id, failed)) });
  for (const cred of rows) await markCredentialFailed(cred, cred.kind === "api_key" ? "The provider no longer accepts this key. Add a new key." : "This sign-in stopped working. Sign in again.");
  return rows.length;
}
