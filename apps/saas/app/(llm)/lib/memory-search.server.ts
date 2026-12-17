import "server-only";
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { agentLlmBinding, llmCredential, type LlmProvider } from "@/lib/db/schema/llm";
import { getVmLlmStatus } from "@/app/(vm)/lib/vm-command";
import { findOrgMitmBox } from "@/app/(mitm)/lib/firewall-commands.server";
import { MEMORY_LIVE_STATES, catalogEntry, memoryMatches, providerBlockMatches, wantedMemoryOf, type IncludedEmbeddings, type LlmCatalogEntry, type ReportedProviderBlock } from "./llm.schema";
import { queueLlmPush, syncAgentLlmFromBox } from "./llm.server";
import { includedEmbeddingsFor, includedEmbeddingsForOrgs } from "./memory-embeddings.server";

/**
 * Memory search, control-plane side (apps/saas/docs/features/agent-memory.md).
 *
 * Every agent of an organisation whose included AI tokens can pay searches by meaning, whatever
 * model it answers with — `wantedMemoryOf` is where that rule lives. The two exceptions are an
 * agent holding its own OpenAI key, which OpenClaw already gives embeddings for and which a block
 * of ours would only force to reindex, and an organisation whose tokens cannot pay at all.
 *
 * Putting the block on a box is the firewall's job; this file only notices when a box does not
 * have what it should and asks for a push. That is also how existing agents pick the feature up:
 * nothing is re-proposed, nobody is asked for a code.
 */

/** The firewall stores and forwards `providerBlocks` on a push (mitm-agent software.ts). */
const LLM_BLOCKS_FEATURE = "llm_blocks";
/** How often the sweep may push to one agent only because its provider block is behind. */
const STALE_BLOCK_PUSH_EVERY_MS = 24 * 3_600_000;

/** Agents read in one sweep, oldest first and rotated, so a long list still comes round. */
const AGENTS_PER_RUN = 60;
/** Boxes read at once. Each read waits on a box that may be slow or gone. */
const READ_CONCURRENCY = 6;
/** Pushes queued in one sweep, however many agents are behind: the firewall's queue is shared. */
const PUSHES_PER_RUN = 20;
/** The sweep gives up here and leaves the rest to the next hour, well inside a function's budget. */
const RUN_BUDGET_MS = 90_000;

/**
 * The embeddings descriptor an agent's box should have, from its live bindings and its
 * organisation's included tokens.
 *
 * `included` is passed in by the sweep, which reads every organisation in its window at once; on
 * its own (the admin panel, a single agent) it is read here.
 */
export async function wantedMemoryFor(agent: { id: string; organizationId: string }, included?: IncludedEmbeddings): Promise<LlmCatalogEntry["memory"] | null> {
  return wantedMemoryOf(await liveBindings(agent.id), included !== undefined ? included : await includedEmbeddingsFor(agent.organizationId));
}

/** The agent's live bindings with their credential's provider: what both checks of the sweep read. */
function liveBindings(vmId: string) {
  return db
    .select({ provider: llmCredential.provider, state: agentLlmBinding.state })
    .from(agentLlmBinding)
    .innerJoin(llmCredential, eq(llmCredential.id, agentLlmBinding.credentialId))
    .where(and(eq(agentLlmBinding.vmId, vmId), inArray(agentLlmBinding.state, [...MEMORY_LIVE_STATES]), inArray(llmCredential.state, [...MEMORY_LIVE_STATES])));
}

/** What one agent needs, or null when it is already right or cannot say. */
async function verdict(
  agent: { id: string; name: string; domainSuffix: string; organizationId: string; saasPrivateKey: string | null },
  included: IncludedEmbeddings,
): Promise<{ want: string | null; has: string | null; staleBlocks?: string[] } | null> {
  let status: Awaited<ReturnType<typeof getVmLlmStatus>>;
  const readSince = new Date();
  try {
    status = await getVmLlmStatus(agent);
  } catch {
    return null; // down, or still coming up: both settle by themselves
  }
  // The same read says which model the box runs: settle the rows against it first, so the
  // bindings the memory check below reads are the ones the box actually has.
  await syncAgentLlmFromBox(agent, status.model, new Date(), readSince).catch((error) => console.error("[memory] box sync failed", { vmId: agent.id, error }));
  const bindings = await liveBindings(agent.id);
  const wanted = wantedMemoryOf(bindings, included);
  const reported = status.memory;
  // The same push also carries the current provider blocks, so a box whose block is out of date
  // (no prompt-caching switches yet) is settled by it too.
  const staleBlocks = await staleProviderBlocks(agent, bindings, status.blocks);
  // An agent build from before memory search reports no `memory` at all. It cannot be told apart
  // from a box that simply has none, and pushing at it would repeat every hour for the life of
  // the box — so it is left alone until it updates.
  // Matched against the descriptor, not just "is anything set": a box carrying a block from a
  // credential the organisation dropped, and one whose index rebuild failed, both need the push.
  if ((!reported || memoryMatches(reported, wanted)) && !staleBlocks.length) return null;
  return {
    want: wanted?.model ?? null,
    has: !reported ? null : reported.indexError ? `${reported.model} (index failed)` : reported.model,
    ...(staleBlocks.length ? { staleBlocks } : {}),
  };
}

/**
 * The OpenClaw providers whose block on this box is not the current one, among the credentials
 * the agent answers with (`providerBlockMatches`). Empty unless both sides can settle it: a box
 * that reports its blocks, and a firewall that forwards `providerBlocks` (`llm_blocks`). Without
 * the second, the push would carry the block the firewall already had and the box would still be
 * behind on the next sweep, every hour, for ever.
 */
async function staleProviderBlocks(
  agent: { id: string; organizationId: string },
  bindings: Array<{ provider: LlmProvider }>,
  reported: ReportedProviderBlock[] | undefined,
): Promise<string[]> {
  if (!reported) return [];
  const stale = bindings.flatMap((r) => {
    const entry = catalogEntry(r.provider);
    return entry.included && !providerBlockMatches(reported, entry.openclawProvider, entry.included.providerBlock) ? [entry.openclawProvider] : [];
  });
  if (!stale.length) return [];
  const firewall = await findOrgMitmBox(agent.organizationId);
  if (!firewall?.software?.features?.includes(LLM_BLOCKS_FEATURE)) return [];
  // At most one push a day for this reason. Every push carries the current block, so one that was
  // queued since and did not settle the box will not settle it on the next hour either (a block
  // OpenClaw normalises, a firewall that does not hold the agent), and each one that reaches the
  // box restarts its gateway.
  const recent = await db.query.firewallCommand.findFirst({
    where: and(
      eq(firewallCommand.organizationId, agent.organizationId),
      eq(firewallCommand.action, "llm.push"),
      gt(firewallCommand.createdAt, new Date(Date.now() - STALE_BLOCK_PUSH_EVERY_MS)),
      sql`${firewallCommand.payload}->>'vmId' = ${agent.id}`,
      sql`${firewallCommand.payload} ? 'providerBlocks'`,
    ),
    columns: { id: true },
  });
  return recent ? [] : [...new Set(stale)];
}

/**
 * One pass over the running agents: read what each box has and queue a push for the ones that
 * disagree with what their bindings and their organisation's included tokens say they should have.
 *
 * Oldest first from a rotating offset, the same trick the re-bind sweep uses: a fixed window at
 * the front would check the same agents every hour and never reach the rest.
 *
 * `AGENTS_PER_RUN` and `PUSHES_PER_RUN` are what decide how long a fleet takes to pick up a change
 * in the rule: 20 pushes an hour, so an estimate of the convergence time is the number of agents
 * that now qualify divided by 20, in hours. The window rotates, so no agent is starved.
 */
export async function runReconcileAgentMemory(now: Date = new Date()): Promise<{ read: number; pushed: number; skipped: number }> {
  const agents = await db.query.vm.findMany({ where: and(eq(vm.role, "openclaw"), eq(vm.status, "running")), orderBy: [asc(vm.createdAt)], columns: { id: true, name: true, domainSuffix: true, transportName: true, organizationId: true, saasPrivateKey: true } });
  if (!agents.length) return { read: 0, pushed: 0, skipped: 0 };
  const window = Math.min(agents.length, AGENTS_PER_RUN);
  const offset = agents.length > window ? Math.floor(now.getTime() / 3_600_000) % agents.length : 0;
  const queue = Array.from({ length: window }, (_, i) => agents[(offset + i) % agents.length]);
  // One read for the whole window: every agent's verdict needs its organisation's included tokens,
  // and a query per agent would be sixty round trips to say "nothing to do".
  const included = await includedEmbeddingsForOrgs(queue.map((a) => a.organizationId));

  const deadline = Date.now() + RUN_BUDGET_MS;
  let read = 0;
  let pushed = 0;
  let skipped = 0;
  let next = 0;
  const worker = async () => {
    for (;;) {
      if (pushed >= PUSHES_PER_RUN || Date.now() > deadline) return;
      const agent = queue[next++];
      if (!agent) return;
      // One organisation's box must never stop the sweep.
      try {
        const v = await verdict(agent, included.get(agent.organizationId) ?? null);
        read++;
        if (!v) continue;
        if (await queueLlmPush(agent)) {
          pushed++;
          console.info(v.staleBlocks ? "[memory] queued a push to settle memory search and provider blocks" : "[memory] queued a push to settle memory search", { vmId: agent.id, ...v });
        } else {
          // No firewall, or an agent with neither a model nor anything to pay for its embeddings:
          // nothing this sweep can do about it.
          skipped++;
        }
      } catch (error) {
        console.error("[memory] reconcile failed for one agent", { vmId: agent.id, error });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, queue.length) }, worker));
  return { read, pushed, skipped };
}
