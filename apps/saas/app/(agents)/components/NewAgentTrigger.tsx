"use client";

import { Slot } from "@radix-ui/react-slot";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { AddAgentYouRunDialog } from "@/app/(vm)/components/Adoption";
import type { AgentHereView } from "@/app/(vm)/lib/adopted";
import { orpc } from "@/lib/orpc.client";
import type { AgentQuota, CreatedAgent } from "../lib/agents.schema";
import { CreateAgentModal, type CreateAgentApi } from "./CreateAgentModal";

/**
 * Wraps any element (a Button, a QuickActionTile) and turns it into a create-agent trigger, so the
 * five "New agent" entry points across the console share one modal implementation.
 *
 * `initialQuota` comes from the server component that renders the trigger, so the footer shows the
 * right state on first paint; the quota is re-fetched on open in case an agent was created or
 * deleted since the page was rendered.
 */
export function NewAgentTrigger({
  initialQuota = null,
  children,
  onCreated,
  api,
  adopted = false,
  here = null,
}: {
  initialQuota?: AgentQuota | null;
  /** The organization runs its own firewall: new agents are ones it runs (from the server page). */
  adopted?: boolean;
  /** With `adopted`: what to do for an OpenClaw on the firewall's own machine (`agentHereView`). */
  here?: AgentHereView | null;
  children: React.ReactNode;
  onCreated?: (agent: CreatedAgent) => void;
  api?: CreateAgentApi;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [quota, setQuota] = useState<AgentQuota | null>(initialQuota);
  // An organization whose firewall it runs itself adds agents it runs, never one ControlClaw creates
  // (all created or all adopted, docs/plans/byoc.md §17). The server page says which.

  const handleOpen = () => {
    setOpen(true);
    const fetchQuota = api?.getAgentQuota ?? (() => orpc.agents.getAgentQuota());
    fetchQuota()
      .then(setQuota)
      .catch(() => {
        /* keep the server-rendered quota */
      });
  };

  return (
    <>
      <Slot onClick={handleOpen} data-testid="new-agent-trigger">
        {children}
      </Slot>
      {adopted ? (
        <AddAgentYouRunDialog open={open} onOpenChange={setOpen} onAdded={() => router.refresh()} here={here} />
      ) : (
        <CreateAgentModal
          open={open}
          onOpenChange={setOpen}
          quota={quota}
          api={api}
          onCreated={(agent) => {
            // Refresh the server components so the agent count, grid and activity feed pick it up.
            router.refresh();
            onCreated?.(agent);
          }}
          onReady={() => router.refresh()}
        />
      )}
    </>
  );
}
