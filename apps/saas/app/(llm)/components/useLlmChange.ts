"use client";

import { orpc } from "@/lib/orpc.client";
import { useFirewallChange } from "@/app/(channels)/components/useFirewallChange";
import type { LlmChangeView } from "../lib/llm.schema";

export { IDLE, type Busy } from "@/app/(channels)/components/useFirewallChange";

/**
 * Follows one model-provider change from proposal to outcome. The mechanics are shared with the
 * channel connections (`useFirewallChange`); this only binds the LLM RPC and the shape of a
 * provisional row.
 */
export function useLlmChange(opts: { live: boolean; initial: LlmChangeView | null; onSettled: () => void | Promise<unknown> }) {
  return useFirewallChange<LlmChangeView>({
    live: opts.live,
    initial: opts.initial,
    onSettled: opts.onSettled,
    rpc: { getChange: orpc.llm.getChange, confirm: orpc.llm.confirm, cancel: orpc.llm.cancel },
    blank: (changeId) => ({
      id: changeId,
      vmId: null,
      credentialId: null,
      provider: "openai",
      kind: "add",
      summary: "",
      status: "queued",
      tofu: false,
      sentVia: null,
      withNewAgent: false,
      attemptsLeft: null,
      expiresAt: null,
      login: null,
      error: null,
      createdAt: new Date().toISOString(),
      stuck: false,
    }),
  });
}
