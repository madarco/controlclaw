import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { llmCredential, orgAiQuota } from "@/lib/db/schema/llm";
import { MEMORY_LIVE_STATES, type IncludedEmbeddings, type IncludedEmbeddingsOff } from "./llm.schema";
import { gatewayKeysConfigured } from "./ai-gateway-keys.server";
import { planAiTokens } from "./included-ai-plan.server";

/**
 * Who pays for an agent's memory-search embeddings (apps/saas/docs/features/agent-memory.md).
 *
 * Every organisation on a plan gets an AI Gateway key, and search by meaning runs on it for every
 * agent — whatever model the agent answers with. `wantedMemoryOf` decides the descriptor; this
 * file answers the one question it cannot: can the organisation's included tokens pay right now.
 *
 * A module of its own because both sides of the push need it — `llm.server` when it builds the
 * command and `memory-search.server` when the hourly sweep reads a box — and both of those
 * already import each other. It holds nothing but the two reads.
 */

/** A quota row that can pay. Only `active`: see `includedEmbeddingsFor`. */
const PAYING_QUOTA_STATE = "active";

/**
 * The organisation's included tokens, when they can pay for embeddings right now.
 *
 * Three ways to get null, all of them "keyword search, as before": no quota row or a `disabled`
 * one (no plan, or a plan that ended), `exhausted` (the month's allowance is spent — it comes back
 * with the reset on the 1st), and a key the firewall does not hold, which covers `failed` and a
 * credential somebody's removal took away.
 *
 * What is deliberately *not* here is ControlClaw's own gateway credit running out
 * (`includedAiPaused`, docs/ops/ai-gateway-credit.md). That is a platform outage measured in
 * hours, and taking the descriptor off a box and putting it back would make every agent rebuild
 * its index twice for nothing. Embeddings fail while it lasts, OpenClaw keeps ranking by keyword,
 * and the console already says so on the agent's own Model page.
 */
export async function includedEmbeddingsFor(organizationId: string): Promise<IncludedEmbeddings> {
  return (await includedEmbeddingsStatus(organizationId)).pays;
}

/**
 * The same answer plus *why not*, for the one line the agent's Model page shows.
 *
 * The difference matters because only one of the reasons is something a person can act on. An
 * organisation that has a provider key of its own is never handed the tokens by itself — the
 * heartbeat's gate leaves it alone so it is not sent a confirmation code nobody asked for
 * (`onFirewallBeat`) — so its line points at **Turn on included tokens**. A month that is used up
 * points at nothing: it comes back on the 1st, and offering to turn on what is already on would
 * be wrong.
 *
 * `can_enable` is held to the same conditions as the card's own button (`runGetIncludedAi`'s
 * `canEnable`), or the Model page would send somebody to a card that has no button on it: the
 * deployment has to have gateway keys set up at all, the plan has to include tokens, and there has
 * to be a firewall to give the key to. The caller passes `hasFirewall` because the one page that
 * shows this line has already read the box for its own header.
 */
export async function includedEmbeddingsStatus(organizationId: string, { hasFirewall = true }: { hasFirewall?: boolean } = {}): Promise<{ pays: IncludedEmbeddings; off: IncludedEmbeddingsOff | null }> {
  const rows = await db
    .select({ credentialId: orgAiQuota.credentialId, quotaState: orgAiQuota.state, credState: llmCredential.state })
    .from(orgAiQuota)
    .leftJoin(llmCredential, eq(llmCredential.id, orgAiQuota.credentialId))
    .where(eq(orgAiQuota.organizationId, organizationId))
    .limit(1);
  const row = rows[0];
  const live = !!row?.credentialId && !!row.credState && (MEMORY_LIVE_STATES as readonly string[]).includes(row.credState);
  if (row && row.quotaState === PAYING_QUOTA_STATE && live) return { pays: { credentialId: row.credentialId! }, off: null };
  // They cannot pay. What the line may offer is another question, and it is the button's own
  // question: a deployment with no gateway credentials, or a plan with no tokens, has nothing to
  // turn on, and `exhausted` has nothing to turn on either — it comes back on the 1st.
  if (row?.quotaState === "exhausted") return { pays: null, off: "exhausted" };
  if (row?.quotaState === "disabled") return { pays: null, off: "no_plan" };
  if (!hasFirewall || !gatewayKeysConfigured() || !(await planAiTokens(organizationId))) return { pays: null, off: "no_plan" };
  return { pays: null, off: "can_enable" };
}

/**
 * The same answer for many organisations in one read, for the hourly sweep: it looks at up to
 * `AGENTS_PER_RUN` agents, and one query per agent would be sixty round trips to say "nothing to
 * do". Organisations that cannot pay are absent from the map rather than mapped to null.
 */
export async function includedEmbeddingsForOrgs(organizationIds: string[]): Promise<Map<string, IncludedEmbeddings>> {
  const out = new Map<string, IncludedEmbeddings>();
  const ids = [...new Set(organizationIds)];
  if (!ids.length) return out;
  const rows = await db
    .select({ organizationId: orgAiQuota.organizationId, credentialId: orgAiQuota.credentialId })
    .from(orgAiQuota)
    .innerJoin(llmCredential, eq(llmCredential.id, orgAiQuota.credentialId))
    .where(and(inArray(orgAiQuota.organizationId, ids), eq(orgAiQuota.state, PAYING_QUOTA_STATE), inArray(llmCredential.state, [...MEMORY_LIVE_STATES])));
  for (const r of rows) if (r.credentialId) out.set(r.organizationId, { credentialId: r.credentialId });
  return out;
}
