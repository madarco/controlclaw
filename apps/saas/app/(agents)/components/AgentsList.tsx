"use client";

import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Bot, Plus, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { orpc } from "@/lib/orpc.client";
import type { AgentQuota } from "../lib/agents.schema";
import { newAgentTileNote } from "../lib/new-agent-note";
import { foldListRead } from "../lib/list-read";
import { openClawIsSettling, openClawStateOf } from "../lib/openclaw-state";
import { useAgentsLive } from "../lib/use-agents-live";
import type { AgentVm, OpenClawState } from "./AgentCard";
import { AgentLiveCard } from "./AgentLiveCard";
import { AgentsTable } from "./AgentsTable";
import { CreateAgentModal } from "./CreateAgentModal";
import { AddAgentYouRunDialog } from "@/app/(vm)/components/Adoption";
import type { AdoptionStateView } from "@/app/(vm)/lib/adopt.schema";
import Link from "next/link";
import { Button } from "@/components/ui/button";

// OpenClaw process state is tracked PER VM, separately from vm.status. The map
// is populated lazily: by best-effort getVmStatus probes (background, ignored
// on error) and by the response of explicit start/stop actions.
type OpenClawMap = Record<string, OpenClawState | undefined>;

/** Statuses that resolve on their own (cloud-init, /ready, Hetzner power ops) — poll while any persist. */
const TRANSITIONAL = new Set([
  "creating",
  "initializing",
  "starting",
  "stopping",
  "deleting",
]);
const TRANSITIONAL_POLL_MS = 5000;
const PAIRING_POLL_MS = 30_000;

// A box reports `running` as soon as the vm-agent calls /ready, which happens while ansible is
// still installing OpenClaw - roughly 75s before the gateway is actually up. Without this, the
// first probe caches "inactive" and nothing ever re-probes, so a healthy agent reads "OpenClaw
// stopped" until the page is reloaded. Keep probing a freshly-running box until it reports
// active, but only for this long, so a legitimately stopped agent is not polled forever.
const OPENCLAW_SETTLE_MS = 5 * 60 * 1000;
/**
 * How often running agents' OpenClaw is read when nothing is settling: the agent page's idle pace
 * for a few agents, once a minute for more (one box read per agent per read, per open tab).
 */
const OPENCLAW_IDLE_POLL_MS = 20_000;
const OPENCLAW_IDLE_POLL_MANY_MS = 60_000;
const OPENCLAW_IDLE_POLL_FEW = 5;

/** How long to wait before the second try of a first read that failed (see `foldListRead`). */
const LIST_RETRY_MS = 2000;

export type AgentsView = "cards" | "list";
/** The reader's Cards / List choice, kept in this browser only. */
export const AGENTS_VIEW_KEY = "cc-agents-view";

export function AgentsList({
  initialQuota = null,
  canManage = true,
  view = "cards",
  adoption: adoptionInitial = null,
}: {
  /** Adopting machines (docs/plans/byoc.md), from the server page; null when it is off and unused. */
  adoption?: AdoptionStateView | null;
  initialQuota?: AgentQuota | null;
  /** Members see the agents and open them; creating one belongs to owners and admins
   *  (agents.createAgent enforces it — this only keeps the dead control off the screen). */
  canManage?: boolean;
  /** Cards or the table; the switch is in the page's header (`AgentsViewSwitch`). */
  view?: AgentsView;
}) {
  const [vms, setVms] = useState<AgentVm[]>([]);
  const [loading, setLoading] = useState(true);
  // Traffic lines, last actions and the health check's unreachable agents.
  const live = useAgentsLive();
  const [openClaw, setOpenClaw] = useState<OpenClawMap>({});
  const [createOpen, setCreateOpen] = useState(false);
  /** The organization's firewall runs on its own machine: new agents are ones it runs too (byoc.md). */
  const adoption = adoptionInitial;
  const adoptedOrg = adoption?.firewall === "adopted";
  const [approving, setApproving] = useState(false);
  const [waitingDone, setWaitingDone] = useState(false);
  const approve = async () => {
    setApproving(true);
    try {
      const r = await orpc.adopt.approvePaired({});
      toast.success(r.added === 1 ? "Added 1 agent." : `Added ${r.added} agents.`);
      setWaitingDone(true);
      void refresh();
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : "Couldn’t add them. Try again.");
    } finally {
      setApproving(false);
    }
  };
  const waitingNotice =
    adoption?.waiting && !waitingDone ? (
      <div className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-ask-border bg-ask-soft px-4 py-3 text-[13.5px] text-ask-fg" data-testid="agents-waiting-paired">
        <span className="min-w-0 flex-1">
          {adoption.waiting.count === 1 ? "1 agent paired on your firewall is waiting." : `${adoption.waiting.count} agents paired on your firewall are waiting.`}{" "}
          {adoption.waiting.perAgent !== null
            ? `Each is ${new Intl.NumberFormat("en-US", { style: "currency", currency: adoption.waiting.currency, maximumFractionDigits: 2 }).format(adoption.waiting.perAgent)} a month on your plan.`
            : "Each is a line of its own on your bill."}
        </span>
        {adoption.canManage ? (
          <Button size="sm" onClick={() => void approve()} disabled={approving} data-testid="agents-waiting-add">
            Add them
          </Button>
        ) : null}
      </div>
    ) : null;
  // Paired on the firewall with no room in the plan (F3): said here, where the agents are looked for.
  const notAddedNotice =
    adoption && adoption.notAdded > 0 ? (
      <div className="mb-4 rounded-xl border border-ask-border bg-ask-soft px-4 py-3 text-[13.5px] text-ask-fg" data-testid="agents-not-added">
        {adoption.notAdded === 1 ? "1 agent paired on your firewall is not added" : `${adoption.notAdded} agents paired on your firewall are not added`}: your plan has no
        room. Remove an agent (one that says it paired again first), or change your plan, and {adoption.notAdded === 1 ? "it is" : "they are"} added within a minute.
      </div>
    ) : null;
  const [quota, setQuota] = useState<AgentQuota | null>(initialQuota);
  /**
   * A firewall being kept with no agents behind it. Only asked for once the list comes back empty,
   * which is the only screen where it is the whole story: the person is looking at "no agents" and
   * paying for a box.
   */
  const [keptFirewall, setKeptFirewall] = useState<{ idleSince: string; costPerDay: number } | null>(null);

  /** The rows, or null when the read failed — in which case the list on screen is left alone. */
  const failures = useRef(0);
  const refresh = useCallback(async (): Promise<AgentVm[] | null> => {
    try {
      const rows = await orpc.vm.listVms();
      failures.current = foldListRead(failures.current, true).failures;
      setVms(rows);
      if (rows.length === 0) {
        const fw = await orpc.firewall.get().catch(() => null);
        setKeptFirewall(fw?.box?.idleSince ? { idleSince: fw.box.idleSince, costPerDay: fw.idleCostUsdPerDay } : null);
      } else {
        setKeptFirewall(null);
      }
      return rows;
    } catch (error) {
      const outcome = foldListRead(failures.current, false);
      failures.current = outcome.failures;
      console.error("Failed to load agents", error);
      if (outcome.announce) toast.error("Couldn’t load your agents. Reload the page to try again.");
      return null;
    }
  }, []);

  const refreshQuota = useCallback(() => {
    orpc.agents
      .getAgentQuota()
      .then(setQuota)
      .catch(() => {
        /* keep the last known quota */
      });
  }, []);

  const openCreate = () => {
    setCreateOpen(true);
    refreshQuota();
  };

  // Deadline per VM for the settle poll above, set when we first see a box running. Starting and
  // stopping OpenClaw happens on the agent's settings page, so nothing here clears it early.
  const settleUntil = useRef<Record<string, number>>({});

  // Best-effort: probe OpenClaw status only for VMs that are reachable
  // (vm.status === "running"). Unreachable VMs would just time out — they stay "unknown".
  const probeOpenClaw = (rows: AgentVm[]) => {
    for (const row of rows) {
      if (row.status !== "running") continue;
      if (settleUntil.current[row.id] === undefined) {
        settleUntil.current[row.id] = Date.now() + OPENCLAW_SETTLE_MS;
      }
      orpc.vm
        .getVmStatus({ id: row.id })
        .then((res) => {
          setOpenClaw((prev) => ({
            ...prev,
            [row.id]: openClawStateOf(res),
          }));
        })
        .catch(() => {
          // The box did not answer. Said as "unknown" rather than left at whatever it last said,
          // which could be a "running" from before a reboot.
          setOpenClaw((prev) => ({ ...prev, [row.id]: "unknown" }));
        });
    }
  };

  useEffect(() => {
    let stopped = false;
    (async () => {
      setLoading(true);
      // The first read is the one that lands right after a destroy redirected here, so it is the
      // one that gets a second chance before anything is said.
      let rows = await refresh();
      if (rows === null && !stopped) {
        await new Promise((r) => setTimeout(r, LIST_RETRY_MS));
        if (stopped) return;
        rows = await refresh();
      }
      if (stopped) return;
      setLoading(false);
      probeOpenClaw(rows ?? []);
    })();
    return () => {
      stopped = true;
    };
  }, [refresh]);

  // While anything is mid-transition, keep refreshing: listVms is a plain DB read and the
  // /api/vm-agent/ready callback is what writes the final "running" status.
  useEffect(() => {
    // An agent pairing its disk is usually done within minutes, and can stay so for an hour (its
    // firewall is down): the list is read again for it too, slowly, so the card clears by itself.
    const moving = vms.some((v) => TRANSITIONAL.has(v.status));
    if (!moving && !vms.some((v) => (v as { diskNote?: string | null }).diskNote === "pairing")) return;
    const id = setInterval(async () => {
      const rows = await refresh();
      if (rows && moving) probeOpenClaw(rows.filter((r) => r.status === "running"));
    }, moving ? TRANSITIONAL_POLL_MS : PAIRING_POLL_MS);
    return () => clearInterval(id);
  }, [vms, refresh]);

  // Second poll: a box can be `running` while OpenClaw is still being installed, which the
  // transitional poll above does not cover because the VM itself has stopped transitioning. Past
  // the settle window it goes on only while the box itself says OpenClaw is on its way somewhere
  // (starting, restarting, crashing): that is a box that answers, and one whose card is otherwise
  // left saying "starting" for good.
  const settling = vms.filter((v) => {
    if (v.status !== "running") return false;
    const state = openClaw[v.id] ?? "unknown";
    if (openClawIsSettling(state)) return true;
    return state !== "active" && Date.now() < (settleUntil.current[v.id] ?? 0);
  });
  const settlingIds = settling.map((v) => v.id).join(",");

  useEffect(() => {
    if (!settlingIds) return;
    const id = setInterval(() => {
      probeOpenClaw(vms.filter((v) => settlingIds.split(",").includes(v.id)));
    }, TRANSITIONAL_POLL_MS);
    return () => clearInterval(id);
    // `settlingIds` is a stable string key for the set being polled; depending on `vms` directly
    // would restart the interval on every list refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settlingIds]);

  // And at the agent page's own idle pace for the rest: an OpenClaw a model change stops (or that
  // stops by itself) shows here as it does on the agent's page (T-famfix), and then the settling
  // poll above takes it from there. Only while the tab is visible.
  const runningIds = vms
    .filter((v) => v.status === "running")
    .map((v) => v.id)
    .join(",");
  useEffect(() => {
    if (!runningIds) return;
    const id = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      probeOpenClaw(vms.filter((v) => runningIds.split(",").includes(v.id)));
    }, runningIds.split(",").length > OPENCLAW_IDLE_POLL_FEW ? OPENCLAW_IDLE_POLL_MANY_MS : OPENCLAW_IDLE_POLL_MS);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runningIds]);

  // One modal instance for both the empty state and the grid tile. An organization whose firewall
  // it runs itself adds agents it runs (all created or all adopted, byoc.md §17).
  const modal = adoptedOrg ? (
    <AddAgentYouRunDialog open={createOpen} onOpenChange={setCreateOpen} onAdded={() => refresh()} here={adoption?.here ?? null} />
  ) : (
    <CreateAgentModal
      open={createOpen}
      onOpenChange={setCreateOpen}
      quota={quota}
      onCreated={() => {
        refresh();
        refreshQuota();
      }}
      onReady={() => {
        refresh();
        refreshQuota();
      }}
    />
  );

  if (loading && vms.length === 0) {
    return (
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3" data-tour="agents-list">
        {[0, 1, 2].map((i) => (
          <div
            key={i}
            className="h-40 animate-pulse rounded-xl border border-line bg-bg-2"
          />
        ))}
      </div>
    );
  }

  // Shown above both empty states: it is as true for a member as for an owner, and a member who
  // cannot create an agent is exactly the person who will wonder what is still running.
  const keptNotice = keptFirewall ? (
    <div
      className="mb-4 flex gap-3 rounded-xl border border-ask-border bg-ask-soft px-4 py-3 text-[13.5px] text-ask-fg"
      data-testid="agents-kept-firewall"
    >
      <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />
      <div>
        Your firewall stays on and has been idle since {new Date(keptFirewall.idleSince).toLocaleDateString()}, at $
        {keptFirewall.costPerDay} a day. It still stores your channel tokens, your model keys and the certificate authority
        your agents trust. Your next agent picks up where the last one stopped.{" "}
        <Link href="/dashboard/firewall" className="font-medium underline">
          Open Firewall
        </Link>
      </div>
    </div>
  ) : null;

  if (vms.length === 0 && !canManage) {
    return (
      <>
      {keptNotice}
      <div
        data-testid="agents-empty-readonly"
        className="rounded-xl border border-dashed border-line bg-surface p-12 text-center"
      >
        <div className="text-base font-semibold text-ink">No agents yet</div>
        <div className="mt-1 text-sm text-ink-2">Only an owner or admin can create agents. Ask one to add the first.</div>
      </div>
      </>
    );
  }

  // The modal stays in one place in the tree whatever the list shows: it was rendered in each branch,
  // so the first agent added (the list going from empty to a grid) remounted it and lost the pairing code.
  let body: ReactNode;
  if (vms.length === 0) {
    body = (
      <>
        {keptNotice}
        <button
          type="button"
          onClick={openCreate}
          data-testid="new-agent-empty"
          className="flex w-full flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-line bg-surface p-12 text-center transition-colors hover:border-brand/40 hover:bg-bg-2"
        >
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-brand-soft text-brand-ink">
            <Bot className="h-6 w-6" />
          </div>
          <div className="text-base font-semibold text-ink">No agents yet</div>
          <div className="max-w-sm text-sm text-ink-2">
            {adoptedOrg
              ? adoption?.confirmed
                ? "Add your first agent: an OpenClaw on your own machine, behind the firewall you run."
                : "Confirm your firewall on the Firewall page first, then add the agents you run."
              : "Create your first agent. It gets its own private machine behind your firewall and is ready in about a minute."}
          </div>
        </button>
        {!adoptedOrg && adoption?.firewall === "none" ? (
          <p className="mt-3 text-center text-[13px] text-ink-2" data-testid="agents-adopt-hint">
            Or run them on your own machines:{" "}
            <Link href="/dashboard/firewall" className="font-medium underline">
              add a firewall you run
            </Link>
            .
          </p>
        ) : null}
      </>
    );
  } else if (view === "list") {
    body = (
      <div data-tour="agents-list">
        <AgentsTable vms={vms} live={live.byVm} openClaw={openClaw} unreachable={live.unreachable} />
      </div>
    );
  } else {
    body = (
      <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,250px),1fr))] gap-3.5" data-tour="agents-list">
        {vms.map((vmItem) => (
          <AgentLiveCard
            key={vmItem.id}
            vm={vmItem}
            live={live.byVm[vmItem.id]}
            openClaw={openClaw[vmItem.id]}
            unreachable={live.unreachable.includes(vmItem.id)}
            canManage={canManage}
          />
        ))}
        {canManage ? <NewAgentTile onClick={openCreate} note={newAgentTileNote(quota)} adopted={adoptedOrg} /> : null}
      </div>
    );
  }

  return (
    <>
      {waitingNotice}
      {notAddedNotice}
      {body}
      {modal}
    </>
  );
}

/** The dashed "New agent" tile at the end of a grid of agent cards (the design's `lv-new`). */
export function NewAgentTile({ onClick, note, adopted = false }: { onClick?: () => void; note?: string; adopted?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid="new-agent-tile"
      className="flex min-h-[120px] flex-col items-center sm:min-h-[260px] justify-center gap-1.5 rounded-[14px] border-[1.5px] border-dashed border-line-2 bg-transparent p-6 text-center text-ink-2 transition-colors hover:bg-bg-2"
    >
      <Plus className="h-5 w-5" />
      <div className="text-[14px] font-semibold text-ink">{adopted ? "Add an agent you run" : "New agent"}</div>
      <div className="text-[12.5px]">{adopted ? "On your own machine, behind your firewall" : (note ?? "Ready in about a minute")}</div>
    </button>
  );
}
