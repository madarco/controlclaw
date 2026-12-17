import "server-only";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { findOrgMitmBox, queueFirewallCommand } from "@/app/(mitm)/lib/firewall-commands.server";
import { includedEmbeddingsFor } from "@/app/(llm)/lib/memory-embeddings.server";
import { includedMemorySearch } from "@/app/(llm)/lib/included-ai";
import { hasOpenLlmChange, llmPushRetryPlans } from "@/app/(llm)/lib/llm.server";
import { BRAIN_ALLOWED_MODELS } from "./brain-models";

/**
 * The brain's model key (docs/plans/gbrain.md §6): the organization's included AI key, as a
 * placeholder the firewall swaps on `ai-gateway.vercel.sh` and restricts to the brain's own models.
 *
 * It rides the firewall's existing `llm.push`, the one that gives an agent with no model of its own
 * the included key for memory search. A push that names an embeddings payer and no bindings is, to
 * the firewall, exactly that: it records the brain, adds a proxy entry on the brain's `vm_id` with
 * the allow-list sent here, and POSTs `/llm/apply` to the brain with the placeholder in
 * `memory.apiKey`. The brain's vm-agent writes that one value into GBrain's env file. So the firewall
 * needs no brain-specific code, and nothing here or on the brain ever holds the real key.
 *
 * `embeddings: null` is the other direction: the allowance ran out or the plan ended. The firewall
 * takes the entry off the proxy and pushes `memory: null`, and the brain puts its key back to a
 * placeholder nothing swaps, so its calls are refused where they are made rather than billed.
 */
export async function queueBrainPush(box: Pick<typeof vm.$inferSelect, "id" | "name" | "domainSuffix" | "organizationId">): Promise<boolean> {
  const firewall = await findOrgMitmBox(box.organizationId);
  if (!firewall) return false;
  const included = await includedEmbeddingsFor(box.organizationId);
  await queueFirewallCommand({
    organizationId: box.organizationId,
    mitmVmId: firewall.id,
    action: "llm.push",
    payload: {
      vmId: box.id,
      name: box.name,
      // The name the box was created under (T-105): the firewall reaches the brain through it.
      hostname: agentHostname(box),
      embeddings: included
        ? {
            credentialId: included.credentialId,
            // Nothing on the brain reads `dreaming` (that is OpenClaw's), but the firewall's parser
            // wants the descriptor whole.
            memory: { ...includedMemorySearch(), dreaming: false },
            allowedModels: [...BRAIN_ALLOWED_MODELS],
          }
        : null,
    },
  });
  return true;
}

/**
 * How long a brain's failed key push is sent again: longer than an agent's 30 minutes, because what
 * it waits for is the brain's certificate, and a slow or rate-limited CA can take that long. Past it,
 * the hourly push below.
 */
export const BRAIN_KEY_RETRY_WINDOW_MS = 2 * 60 * 60_000;

/**
 * A brain's key again when the push did not reach it, on the firewall's beat, on the agents' plan
 * (`llmPushRetryPlan`: 30 s, 1 min, 2 min, … up to 5 minutes apart) for `BRAIN_KEY_RETRY_WINDOW_MS`.
 * Not while a model change is open: it re-applies the firewall's model store when it lands.
 *
 * `/ready` queues the first push as the brain comes up, and that lands before Caddy has the brain's
 * certificate: the firewall cannot reach it ("fetch failed"), and the brain waited for the hourly
 * push below, up to an hour with no embeddings and no Ask (T-221, seen live 2026-11-20).
 */
export async function retryFailedBrainPushes(box: Pick<typeof vm.$inferSelect, "organizationId">, now: Date = new Date()): Promise<boolean> {
  const brains = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, box.organizationId), eq(vm.role, "gbrain"), eq(vm.status, "running")),
    columns: { id: true, name: true, domainSuffix: true, transportName: true, organizationId: true },
  });
  if (!brains.length) return false;
  if (await hasOpenLlmChange(box.organizationId, now)) return false;
  const plans = await llmPushRetryPlans(box.organizationId, brains.map((b) => b.id), now, BRAIN_KEY_RETRY_WINDOW_MS);
  for (const b of brains) {
    if (plans.get(b.id)?.kind !== "due") continue;
    if (await queueBrainPush(b)) return true;
  }
  return false;
}

/**
 * Every running brain, re-pushed. Hourly, from the same job that settles agents' memory search.
 *
 * The included key's placeholder changes whenever the firewall is given the key again (a firewall
 * rebuild, a lost key), and an allowance runs out and comes back on the 1st; neither passes through
 * the brain. A push the brain already has is a no-op there (it rewrites and restarts only on a
 * change), so asking every hour costs one firewall command per brain and repairs any of those within
 * the hour.
 */
export async function runReconcileBrainKeys(): Promise<{ pushed: number }> {
  const brains = await db.query.vm.findMany({
    where: and(eq(vm.role, "gbrain"), eq(vm.status, "running")),
    columns: { id: true, name: true, domainSuffix: true, transportName: true, organizationId: true },
  });
  let pushed = 0;
  for (const b of brains) {
    try {
      if (await queueBrainPush(b)) pushed++;
      const { ensureBrainEgressRules } = await import("@/app/(vm)/lib/provisioning");
      await ensureBrainEgressRules(b);
    } catch (error) {
      console.error("[brain] key push failed", { vmId: b.id, error });
    }
  }
  return { pushed };
}
