import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { agentLlmBinding, llmCredential } from "@/lib/db/schema/llm";
import { channelConnection } from "@/lib/db/schema/channels";
import type { AgentChannelType } from "@/lib/db/schema/channels";
import { bindingAnswers, modelDisplayName, llmPushRetrying } from "@/app/(llm)/lib/llm.schema";
import type { LlmProvider } from "@/lib/db/schema/llm";
import { llmPushRetryPlans } from "@/app/(llm)/lib/llm.server";

/**
 * The two lines an agent card carries beyond its name: what it answers with, and where people
 * reach it. Both the console overview and `vm.listVms` need them, and both would otherwise spell
 * the same pair of queries out.
 */
export type AgentGlance = {
  /** The model it answers with, as a person would say it. Null while nothing is bound. */
  model: string | null;
  /**
   * No model yet, but the control plane is still sending one to the box (it did not answer in
   * time, usually on its first boot). The card says "Applying model…" rather than "No model yet".
   */
  modelApplying: boolean;
  /** Every channel type people can reach it on, oldest first. Empty means web chat only. */
  channels: AgentChannelType[];
};


/** One indexed read each, for the whole organization, or for some of its agents (`vmIds`). */
export async function loadAgentGlances(organizationId: string, vmIds?: readonly string[]): Promise<Map<string, AgentGlance>> {
  const [primaryModels, liveChannels] = await Promise.all([
    // Joined to the credential for the provider, because what a model is *called* depends on it:
    // the included tokens store `controlclaw/moonshotai/kimi-k2.6`, which a card should show as
    // "Kimi K2.6".
    db
      .select({
        vmId: agentLlmBinding.vmId,
        model: agentLlmBinding.model,
        state: agentLlmBinding.state,
        provider: llmCredential.provider,
      })
      .from(agentLlmBinding)
      .innerJoin(llmCredential, eq(llmCredential.id, agentLlmBinding.credentialId))
      .where(
        and(
          eq(agentLlmBinding.organizationId, organizationId),
          eq(agentLlmBinding.role, "primary"),
          ne(agentLlmBinding.state, "removed"),
          vmIds ? inArray(agentLlmBinding.vmId, [...vmIds]) : undefined,
        ),
      ),
    // Ordered, because an agent may have more than one channel live at once (Telegram and Slack,
    // say) and an unordered read would give the card a different one on every reload.
    db
      .select({ vmId: channelConnection.vmId, type: channelConnection.type })
      .from(channelConnection)
      .where(and(eq(channelConnection.organizationId, organizationId), eq(channelConnection.state, "active"), vmIds ? inArray(channelConnection.vmId, [...vmIds]) : undefined))
      .orderBy(asc(channelConnection.createdAt), asc(channelConnection.id)),
  ]);

  const glances = new Map<string, AgentGlance>();
  const of = (vmId: string): AgentGlance => {
    const existing = glances.get(vmId);
    if (existing) return existing;
    const fresh: AgentGlance = { model: null, modelApplying: false, channels: [] };
    glances.set(vmId, fresh);
    return fresh;
  };

  const failing: string[] = [];
  for (const row of primaryModels) {
    if (!bindingAnswers(row.state)) {
      if (row.state === "failed") failing.push(row.vmId);
      continue;
    }
    of(row.vmId).model = modelDisplayName(row.model, row.provider as LlmProvider);
  }
  // Rare, so only read when there is one: an agent whose model the box has not taken yet.
  if (failing.length) {
    const plans = await llmPushRetryPlans(organizationId, failing);
    for (const vmId of failing) if (llmPushRetrying(plans.get(vmId) ?? { kind: "idle" })) of(vmId).modelApplying = true;
  }
  for (const row of liveChannels) if (row.vmId) of(row.vmId).channels.push(row.type);
  return glances;
}

export const EMPTY_GLANCE: AgentGlance = { model: null, modelApplying: false, channels: [] };
