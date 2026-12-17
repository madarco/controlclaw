"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { ChevronDown, Loader2, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { captureAgentRow, type CaptureAgent } from "../lib/template-capture.schema";
import { TemplateCapturePanel, type CaptureActions } from "./TemplateCapturePanel";

/**
 * "New template" on the Templates page (docs/features/agent-templates.md): a blank one in the
 * editor, or one made from an agent. From an agent is Save as template, started here: pick one of
 * the organization's agents, and the panel an agent's own page has takes over, with its dialog that
 * says what is read, its draft and its checks. Nothing here reads an agent by another way.
 */
export function NewTemplateMenu({ onFromAgent }: { onFromAgent: () => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="brand" className="h-[38px] gap-[7px] rounded-[10px] px-[15px]" data-testid="org-template-new">
          <Plus className="h-[15px] w-[15px]" />
          New template
          <ChevronDown className="h-[14px] w-[14px]" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[19rem]">
        <DropdownMenuItem asChild>
          <Link href="/dashboard/templates/new" className="flex cursor-pointer flex-col items-start gap-0" data-testid="org-template-new-blank">
            <span className="block text-[13.5px] font-medium text-ink">Blank</span>
            <span className="block text-[12.5px] text-ink-2">Write a template in the editor.</span>
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onFromAgent} className="flex cursor-pointer flex-col items-start gap-0" data-testid="org-template-new-from-agent">
          <span className="block text-[13.5px] font-medium text-ink">From an agent</span>
          <span className="block text-[12.5px] text-ink-2">Start from how one of your agents is set up now.</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The picker. `agents` null: still being read. One agent is chosen at a time; the panel under the
 * list is that agent's Save as template, the same one its own page shows.
 */
export function TemplateFromAgentDialog({ open, onOpenChange, agents, failed = false, selected, onSelect, actionsFor }: { open: boolean; onOpenChange: (open: boolean) => void; agents: CaptureAgent[] | null; failed?: boolean; selected: string | null; onSelect: (vmId: string) => void; actionsFor?: (vmId: string) => CaptureActions }) {
  const chosen = agents?.find((a) => a.vmId === selected) ?? null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-[34rem]" data-testid="template-from-agent-dialog">
        <DialogHeader>
          <DialogTitle>New template from an agent</DialogTitle>
          <DialogDescription>Pick an agent. ControlClaw shows what it will read before reading anything. The result is a draft you review and edit before saving.</DialogDescription>
        </DialogHeader>
        {agents === null ? (
          <p className="flex items-center gap-2 text-[13px] text-ink-2" data-testid="template-from-agent-loading">
            {failed ? (
              "Couldn’t load your agents. Close this dialog and try again."
            ) : (
              <>
                <Loader2 size={14} className="animate-spin" /> Loading your agents…
              </>
            )}
          </p>
        ) : agents.length === 0 ? (
          <p className="text-[13px] text-ink-2" data-testid="template-from-agent-none">
            Your organization has no agents yet. Create one first, or start from a blank template.
          </p>
        ) : (
          <ul className="divide-y divide-line rounded-[10px] border border-line" data-testid="template-from-agent-list">
            {agents.map((agent) => {
              const row = captureAgentRow(agent.capture);
              const on = agent.vmId === selected;
              return (
                <li key={agent.vmId}>
                  <button
                    type="button"
                    disabled={!row.pick}
                    aria-pressed={on}
                    onClick={() => onSelect(agent.vmId)}
                    className={cn("flex w-full flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 px-3 py-2 text-left text-[13px]", on ? "bg-brand-soft" : row.pick ? "hover:bg-bg-2" : "cursor-not-allowed")}
                    data-testid="template-from-agent-row"
                    data-pick={row.pick}
                  >
                    <span className={cn("min-w-0 font-medium [overflow-wrap:anywhere]", row.pick ? "text-ink" : "text-ink-2")}>{agent.name}</span>
                    {row.note ? <span className="text-[12.5px] text-ink-2">{row.note}</span> : null}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {chosen ? (
          <div data-testid="template-from-agent-panel">
            <p className="text-[13px] font-semibold text-ink [overflow-wrap:anywhere]">{chosen.name}</p>
            {/* The agent's own Save as template: the same panel, dialog and draft as on its page. */}
            <TemplateCapturePanel key={chosen.vmId} capture={chosen.capture} vmId={chosen.vmId} agentName={chosen.name} actions={actionsFor?.(chosen.vmId)} className="mt-2 border-t-0 pt-0" />
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/** The button and the picker, live. The agents are read when the picker opens, and again while one is being read. */
export function NewTemplateLive() {
  const [open, setOpen] = useState(false);
  const [agents, setAgents] = useState<CaptureAgent[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setAgents(await orpc.templates.capture.agents());
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  // While any agent is being read, not only the one that is picked: its row must not keep saying so after its draft came.
  const waiting = open && !!agents?.some((a) => a.capture.state === "asked");
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => void load(), 4000);
    return () => clearInterval(timer);
  }, [waiting, load]);
  return (
    <>
      <NewTemplateMenu
        onFromAgent={() => {
          // Read when the picker opens, not kept from the last time: an agent may have been started or updated since.
          setAgents(null);
          setFailed(false);
          setSelected(null);
          setOpen(true);
          void load();
        }}
      />
      <TemplateFromAgentDialog
        open={open}
        onOpenChange={setOpen}
        agents={agents}
        failed={failed}
        selected={selected}
        onSelect={setSelected}
        actionsFor={(vmId) => ({
          onStart: async (replace) => {
            await orpc.templates.capture.start({ vmId, replace });
            await load();
          },
          onDiscard: async () => {
            await orpc.templates.capture.discard({ vmId });
            await load();
          },
        })}
      />
    </>
  );
}
