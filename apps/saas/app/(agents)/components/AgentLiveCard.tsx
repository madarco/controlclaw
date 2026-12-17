"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ExternalLink, Eye, FolderOpen, Loader2, MessageSquare, Monitor, Power, ShieldAlert, Sliders, TriangleAlert, Video } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { orpc } from "@/lib/orpc.client";
import { useSupportAddress } from "@/lib/support-context";
import { ActionMenu, Dot } from "@/app/(dashboard)/components/console-ui";
import { UpdateAvailableBadge } from "@/app/(vm)/components/UpdateBits";
import { DiskLockedBadge, DiskNoteBadge } from "@/app/(vm)/components/DiskLockedBadge";
import { diskSectionHref } from "@/app/(vm)/lib/disk-badge";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";
import type { AgentResourcesView } from "@/app/(health)/lib/health.schema";
import { glanceLine } from "../lib/agent-glance";
import { agentLiveStatus, doingLine, type AgentLive, type AgentTraffic } from "../lib/agent-live";
import type { StopLine } from "@/app/(vm)/lib/stop-reason";
import { toast } from "sonner";
import { openClawCanOpen, openClawOpenBlockedReason } from "../lib/openclaw-state";
import { SCREEN_THUMB_REFRESH_MS, SCREEN_THUMB_RETRY_MS } from "../lib/screen-thumb";
import { OPENCLAW_LABEL, setupLine, type AgentVm, type OpenClawState } from "./AgentCard";
import { AdoptedAgentCardLine } from "@/app/(vm)/components/Adoption";

/**
 * One agent on the Overview and the Agents list (the design's `LvCard`): a screen tile with the
 * agent's traffic over it, its name and status, what it is set up with, and Watch, Chat, Meeting and
 * Files. Pressing the tile opens the agent's chat, as Chat does. The tile is a picture of a screen,
 * not the screen: nothing frames the agent's browser (`X-Frame-Options: DENY` on purpose), so Watch
 * opens it in a tab of its own, as the agent's page does (docs/plans/console-v3.md, owner decision 1).
 */

/** What the card reads off an agent row. The list has the whole `AgentVm`; the Overview a part of it. */
export type AgentLiveCardVm = Pick<AgentVm, "id" | "name" | "status"> & Partial<Omit<AgentVm, "id" | "name" | "status">>;

/** How often a running agent's CPU and memory are read again while its card is on screen. */
const RESOURCES_POLL_MS = 60_000;

export function AgentLiveCard({
  vm,
  live,
  openClaw,
  unreachable = false,
  problem = false,
  canManage = true,
  resources: fixedResources,
  demo = false,
  screenThumb = null,
}: {
  vm: AgentLiveCardVm;
  live?: AgentLive | null;
  /** The OpenClaw process, where the page probed it (the Agents list). */
  openClaw?: OpenClawState;
  /** The health check finds that its firewall has not reached it. */
  unreachable?: boolean;
  /** It has an open error on the overview's problems list, which says what. */
  problem?: boolean;
  /** Meeting controls are for owners and admins. */
  canManage?: boolean;
  /** Demo pages: the CPU and memory to draw, instead of asking the agent. */
  resources?: AgentResourcesView | null;
  /** Demo pages: the buttons do nothing. */
  demo?: boolean;
  /** Demo pages: the picture of the screen to draw, instead of asking the agent. */
  screenThumb?: string | null;
}) {
  const router = useRouter();
  const support = useSupportAddress();
  const running = vm.status === "running";
  const setup = setupLine(vm);
  const status = agentLiveStatus({
    status: vm.status,
    killSwitch: vm.killSwitch,
    stopReason: vm.stopReason,
    support,
    unreachable,
    problem,
    openClaw,
    setupFailed: setup?.tone === "block",
    // Read with the rest of `live`; where the page has no `live`, the status stays "Running".
    doing: live ? (live.doing ?? null) : undefined,
  });
  const usable = running && vm.killSwitch !== "stopped";
  // An agent the organization runs at the limited level (byoc.md §7): no screen, meetings or files of its own.
  const limited = vm.adopted?.level === "limited";
  const name = vm.displayName || vm.name;
  const read = useResources(vm.id, usable && !demo && fixedResources === undefined);
  const resources = fixedResources === undefined ? read : fixedResources;

  const open = (mint: () => Promise<{ url: string }>, failure: string) => {
    if (!demo) void openInNewTab(mint, failure);
  };
  const watch = () => open(() => orpc.vm.openAgentBrowser({ id: vm.id }), "Couldn’t open the agent’s screen");
  const chat = () => open(() => orpc.vm.openAgent({ id: vm.id }), "Couldn’t open the agent’s chat. Try again.");
  const meeting = () =>
    open(() => orpc.meetings.open({ vmId: vm.id }), "Couldn’t open Meeting controls. Update the agent and firewall, and check that both are running.");
  const files = () => open(() => orpc.vm.openAgentFiles({ id: vm.id }), "Couldn’t open the agent’s files");
  const offReason = vm.killSwitch === "stopped" ? "The kill switch stopped this agent" : running ? undefined : "The agent isn’t running. Start it first.";
  // Chat lands on OpenClaw itself, so it also waits for the process, where the page probed it.
  const chatBlocked = !usable || !!vm.openPending || (openClaw !== undefined && !openClawCanOpen(openClaw));
  const chatReason = vm.openPending
    ? "Your agent is ready. Its public address is getting a certificate."
    : (offReason ?? (openClaw !== undefined ? openClawOpenBlockedReason(openClaw) : undefined));

  // After the status, under the name: the task it is on, or how long its meeting or call has gone
  // on; when idle, what it is set up with; or the reason behind the status when the status alone
  // does not say it.
  const doing = live?.doing && running && !vm.killSwitch && !unreachable && !status.needsHelp ? live.doing : null;
  const detail: { text: string; tone: "muted" | "block" } | null = doing
    ? null
    : setup
    ? { text: setup.text, tone: setup.tone === "block" ? "block" : "muted" }
    : !running || vm.killSwitch
      ? null
      : unreachable
        ? { text: "Its firewall hasn’t reached it for a few minutes", tone: "block" }
        : openClaw === "crashing"
          ? { text: OPENCLAW_LABEL.crashing.text, tone: "block" }
          : openClaw && openClaw !== "active" && openClaw !== "unknown"
            ? null
            : { text: glanceLine(vm.model ?? null, vm.channels ?? [], vm.modelApplying ?? false), tone: "muted" };

  const pending = vm.pendingRequests ?? 0;
  return (
    <div
      data-testid="agent-card"
      data-tour="agent-card"
      data-status={status.label}
      className={cn(
        "flex min-w-0 flex-col gap-3 rounded-[14px] border bg-surface p-[14px]",
        status.needsHelp || vm.killSwitch === "stopped" ? "border-block-border" : "border-line",
      )}
    >
      <ScreenTile
        name={name}
        running={usable}
        status={status}
        traffic={running ? (live?.traffic ?? null) : null}
        action="chat"
        onOpen={chatBlocked ? undefined : chat}
        blockedReason={chatReason}
        vmId={demo || limited ? undefined : vm.id}
        thumb={demo ? screenThumb : undefined}
        noScreen={limited}
      />

      <div className="flex min-h-[30px] items-center gap-2">
        <Link
          href={`/dashboard/agents/${vm.id}`}
          className="min-w-0 flex-1 truncate text-[15px] font-semibold text-ink hover:underline"
          title={`${name}: settings`}
          data-testid="agent-settings-link"
        >
          {name}
        </Link>
        <ActionMenu
          data-testid="agent-live-menu"
          items={[
            { icon: ExternalLink, label: "Open chat", disabled: chatBlocked, onClick: chat },
            ...(limited ? [] : [{ icon: Monitor, label: "Watch screen", disabled: !usable, onClick: watch }]),
            "-",
            { icon: Sliders, label: "Settings", onClick: () => !demo && router.push(`/dashboard/agents/${vm.id}`) },
          ]}
        />
      </div>

      <div className="-mt-2 flex min-w-0 items-center gap-1.5 text-[12.5px]" title={detail ? `${status.label} · ${detail.text}` : status.label}>
        <Dot tone={status.tone} className="shrink-0 text-[12.5px] whitespace-nowrap" data-testid="agent-status-pill">
          {status.label}
        </Dot>
        {detail ? (
          <span className={cn("min-w-0 truncate", detail.tone === "block" ? "text-block-fg" : "text-ink-2")} data-testid="agent-live-line">
            · {detail.text}
          </span>
        ) : null}
      </div>

      {doing ? (
        // The task on a line of its own, as the design's `lv-task`: the run's title, or how long it has gone on.
        <div className="-mt-2 flex min-w-0 items-center gap-2 text-[13px] text-ink" title={doingLine(doing, new Date())} data-testid="agent-live-task">
          <span className="h-[7px] w-[7px] shrink-0 animate-live-blink rounded-full bg-allow" aria-hidden="true" />
          <span className="min-w-0 truncate">{doingLine(doing, new Date())}</span>
        </div>
      ) : null}

      {pending > 0 || vm.updateAvailable || vm.diskLocked || vm.diskNote ? (
        <div className="-mt-1 flex flex-wrap items-center gap-1.5">
          {pending > 0 ? (
            <Link
              href="/dashboard/requests"
              data-testid="agent-pending-requests"
              className="inline-flex h-5 w-fit items-center gap-1 rounded-full border border-ask-border bg-ask-soft px-2 text-[11px] font-semibold whitespace-nowrap text-ask-fg hover:bg-ask-soft/80"
              title="Waiting for your approval"
            >
              <ShieldAlert className="h-3 w-3" />
              {pending} {pending === 1 ? "approval" : "approvals"}
            </Link>
          ) : null}
          {vm.updateAvailable ? (
            <Link href={`/dashboard/agents/${vm.id}#software`} data-testid="agent-update-available-link">
              <UpdateAvailableBadge className="hover:bg-ask-soft/80" testId="agent-update-available-badge" />
            </Link>
          ) : null}
          {vm.diskLocked ? <DiskLockedBadge href={diskSectionHref({ id: vm.id, role: "openclaw" })} testId="agent-disk-locked-badge" /> : null}
          {vm.diskNote && !vm.diskLocked ? (
            <DiskNoteBadge
              note={vm.diskNote}
              recoverable={vm.diskRecoverable}
              href={diskSectionHref({ id: vm.id, role: "openclaw" })}
              testId={`agent-disk-${vm.diskNote}-badge`}
            />
          ) : null}
        </div>
      ) : null}

      {vm.adopted ? <AdoptedAgentCardLine adopted={vm.adopted} /> : null}

      {status.needsHelp && !vm.adopted ? (
        <div className="flex items-center gap-2.5 rounded-[10px] border border-block-border bg-block-soft py-2 pr-2 pl-3 text-[13px] text-block-fg">
          <span className="min-w-0 flex-1" data-testid="agent-fix-line">
            {status.stop?.unexpected ? "Nobody stopped it from ControlClaw. Open Doctor to start it and see why." : "Run the health check, or ask Doctor to repair it."}
          </span>
          <Button asChild variant="outline-surface" size="sm" className="h-7 shrink-0 px-2.5 text-[12.5px]">
            <Link href={`/dashboard/agents/${vm.id}/doctor`} aria-label={`Fix ${name} with Doctor`}>Fix</Link>
          </Button>
        </div>
      ) : null}

      {status.stop && !status.stop.unexpected && (status.stop.action === "billing" || (status.stop.action === "start" && canManage)) ? (
        <StopActions vmId={vm.id} name={name} stop={status.stop} layer={vm.stopReason?.layer ?? "server"} note={vm.stopReason?.note ?? null} demo={demo} />
      ) : null}

      <div className="mt-auto flex gap-1.5">
        <ResourceChip resources={usable ? resources : null} href={`/dashboard/agents/${vm.id}`} />
        {limited ? null : <ToolButton label="Watch screen" icon={Monitor} onClick={watch} disabled={!usable} reason={offReason} />}
        <ToolButton
          label="Open chat"
          icon={MessageSquare}
          tour="agent-chat"
          onClick={chat}
          disabled={chatBlocked}
          reason={chatReason}
        />
        {/* A limited agent (byoc.md §7) has no screen, meetings or files of its own. */}
        {limited ? null : (
          <>
            <ToolButton
              label="Open Meeting controls"
              icon={Video}
              onClick={meeting}
              disabled={!usable || !canManage}
              reason={!canManage ? "Only owners and admins can open Meeting controls." : offReason}
            />
            <ToolButton label="Open files" icon={FolderOpen} onClick={files} disabled={!usable} reason={offReason} />
          </>
        )}
      </div>
    </div>
  );
}

/**
 * What a deliberate stop offers on the card (docs/features/stop-reasons.md): Start, or Billing when
 * the plan ended. The reason's own words are the status above; a person's note goes in the title.
 */
function StopActions({ vmId, name, stop, layer, note, demo }: { vmId: string; name: string; stop: StopLine; layer: "server" | "openclaw"; note: string | null; demo: boolean }) {
  const router = useRouter();
  const [starting, setStarting] = useState(false);
  const start = async () => {
    if (demo) return;
    setStarting(true);
    try {
      if (layer === "server") await orpc.vm.resumeVm({ id: vmId });
      else await orpc.vm.startVm({ id: vmId });
      router.refresh();
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : `Couldn’t start ${name}`);
    } finally {
      setStarting(false);
    }
  };
  return (
    <div className="-mt-1 flex min-w-0 items-center gap-2 text-[12.5px] text-ink-2" data-testid="agent-stop-actions" title={stop.detail}>
      <span className="min-w-0 flex-1 truncate" data-testid="agent-stop-note">{stop.action === "billing" ? "Paying starts it again." : note ? `“${note}”` : null}</span>
      {stop.action === "billing" ? (
        <Button asChild variant="outline-surface" size="sm" className="h-7 shrink-0 px-2.5 text-[12.5px]">
          <Link href="/settings/billing">Billing</Link>
        </Button>
      ) : (
        <Button variant="outline-surface" size="sm" className="h-7 shrink-0 px-2.5 text-[12.5px]" onClick={start} disabled={starting} aria-label={`Start ${name}`}>
          {starting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Power className="h-3.5 w-3.5" />}
          Start
        </Button>
      )}
    </div>
  );
}

/** What pressing the tile opens: the agent's chat on its card, its screen on its Home tab. */
const TILE_ACTIONS = {
  chat: { label: (name: string) => `Open ${name}’s chat`, hint: "Open chat", icon: MessageSquare },
  watch: { label: (name: string) => `Watch ${name}’s screen`, hint: "Watch", icon: Eye },
} as const;

/** On the screen tile of a limited agent the organization runs. */
export const NO_SCREEN_LINE = "No screen here: an agent you run has its browser on its own machine.";

/**
 * The screen tile: a 320 px picture of the agent's screen, read again every 30 s while the tile is
 * in view (docs/plans/screen-thumbnail.md), or a drawn browser window while there is none. Over the
 * tile's foot, the agent's requests and blocked requests of the last 24 hours, as two lines and
 * today's two counts.
 */
export function ScreenTile({
  name,
  running,
  status,
  traffic,
  action,
  onOpen,
  blockedReason,
  vmId,
  thumb: fixedThumb,
  noScreen = false,
}: {
  name: string;
  running: boolean;
  /** A limited agent the organization runs: there is no browser to show, so the tile says so. */
  noScreen?: boolean;
  /** What the dark tile says when there is no screen to watch. */
  status: ReturnType<typeof agentLiveStatus>;
  traffic: AgentTraffic | null;
  /** What pressing the tile opens: it names the tile for screen readers and labels the hover hint. */
  action: keyof typeof TILE_ACTIONS;
  /** None while it cannot open: the tile is then disabled. */
  onOpen?: () => void;
  /** Why it cannot open, shown as the disabled tile's tooltip. */
  blockedReason?: string;
  /** The agent whose screen to ask for while running; none on demo pages. */
  vmId?: string;
  /** Demo pages: the picture to draw instead of asking. */
  thumb?: string | null;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const read = useScreenThumb(ref, vmId, running && !noScreen && fixedThumb === undefined);
  const thumb = running && !noScreen ? (fixedThumb === undefined ? read : fixedThumb) : null;
  const { label, hint, icon: HintIcon } = TILE_ACTIONS[action];
  return (
    <button
      ref={ref}
      type="button"
      onClick={onOpen}
      disabled={!onOpen}
      // While it cannot open, the tile is read by what it shows (the status, or the picture), and
      // the reason is its tooltip; the hover hint names the action while it can.
      aria-label={onOpen ? label(name) : undefined}
      title={onOpen ? undefined : blockedReason}
      data-testid="agent-live-screen"
      className="group relative block w-full rounded-[10px] text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:cursor-default"
    >
      <div
        className={cn(
          "aspect-[16/10] overflow-hidden rounded-[10px] border border-line-2 transition-[filter] group-enabled:group-hover:brightness-95",
          running ? "bg-bg" : "bg-[#1b1f26]",
        )}
      >
        {thumb ? (
          // A data URL from the console's own origin: the agent never serves this page directly.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={thumb} alt={`${name}’s screen`} data-testid="agent-live-thumb" className="h-full w-full object-cover object-top" />
        ) : running && noScreen ? (
          <div className="flex h-full flex-col items-center justify-center gap-1.5 px-4 text-center text-[12px] text-ink-2" data-testid="agent-live-no-screen">
            <Monitor className="h-5 w-5 opacity-60" />
            {NO_SCREEN_LINE}
          </div>
        ) : running ? (
          <div className="flex h-full flex-col">
            <div className="flex items-center gap-1 border-b border-line bg-bg-2 px-2.5 py-1.5" aria-hidden="true">
              <span className="h-1.5 w-1.5 rounded-full bg-line-2" />
              <span className="h-1.5 w-1.5 rounded-full bg-line-2" />
              <span className="h-1.5 w-1.5 rounded-full bg-line-2" />
              <span className="ml-2 h-2.5 w-2/5 rounded-full bg-surface" />
            </div>
            <div className="flex flex-1 flex-col items-center justify-center gap-1.5 pb-6 text-[12px] text-ink-2">
              <Monitor className="h-5 w-5 opacity-60" />
              The agent’s browser
            </div>
          </div>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-1.5 px-3 text-center text-[13px] font-medium text-[#c9d1d9]">
            {status.busy ? (
              <Loader2 className="h-5 w-5 animate-spin text-[#8b93a1]" />
            ) : status.needsHelp ? (
              <TriangleAlert className="h-5 w-5 text-[#ff8a80]" />
            ) : (
              <Power className="h-5 w-5 text-[#8b93a1]" />
            )}
            {status.label}
          </div>
        )}
      </div>
      {onOpen ? (
        <span className="pointer-events-none absolute top-1/2 left-1/2 flex -translate-x-1/2 -translate-y-[70%] items-center gap-1.5 rounded-full bg-ink px-3 py-1.5 text-[12px] font-medium text-surface opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
          <HintIcon className="h-3.5 w-3.5" />
          {hint}
        </span>
      ) : null}
      {running && traffic ? <TrafficOverlay traffic={traffic} /> : null}
    </button>
  );
}

const TW = 100;
const TH = 22;

function trafficPath(data: readonly number[], max: number): string {
  const n = Math.max(1, data.length - 1);
  return data.map((v, i) => `${i ? "L" : "M"}${((i / n) * TW).toFixed(1)} ${(TH - 1 - (v / max) * (TH - 3)).toFixed(1)}`).join(" ");
}

/** The design's `lv-tr`: white on a dark fade, so it reads on the tile in both themes. */
function TrafficOverlay({ traffic }: { traffic: AgentTraffic }) {
  const max = Math.max(1, ...traffic.requests);
  // Blocked requests are few next to the rest; drawn on a third of the scale so a handful shows.
  const blockedMax = Math.max(1, max / 3);
  return (
    <span
      className="pointer-events-none absolute inset-x-px bottom-px flex items-end gap-2.5 rounded-b-[9px] bg-gradient-to-b from-transparent to-[rgb(13_17_23/0.72)] px-2.5 pt-5 pb-1.5"
      data-testid="agent-live-traffic"
    >
      <svg viewBox={`0 0 ${TW} ${TH}`} preserveAspectRatio="none" className="block h-[22px] min-w-0 flex-1" aria-hidden="true">
        <path d={trafficPath(traffic.requests, max)} fill="none" stroke="#fff" strokeOpacity="0.9" strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
        <path d={trafficPath(traffic.blocked, blockedMax)} fill="none" stroke="#ff8a80" strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
      </svg>
      <span className="flex items-center gap-1.5 text-[11px] whitespace-nowrap text-white/80">
        <b className="font-semibold text-white tabular-nums">{traffic.requestsToday.toLocaleString("en-US")}</b> requests
        <i className="h-[3px] w-[3px] rounded-full bg-white/50" />
        <b className="font-semibold text-[#ffb4ab] tabular-nums">{traffic.blockedToday.toLocaleString("en-US")}</b> blocked
      </span>
    </span>
  );
}

function ToolButton({
  label,
  icon: Icon,
  onClick,
  disabled,
  reason,
  tour,
}: {
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  onClick: () => void;
  disabled?: boolean;
  reason?: string;
  /** A `data-tour` anchor for the page help. */
  tour?: string;
}) {
  return (
    <button
      type="button"
      data-tour={tour}
      onClick={onClick}
      disabled={disabled}
      title={disabled && reason ? reason : label}
      aria-label={label}
      className="grid h-8 min-w-0 flex-1 place-items-center rounded-[9px] border border-line bg-surface text-ink-2 transition-colors hover:border-line-2 hover:bg-bg-2 hover:text-ink disabled:cursor-default disabled:opacity-40 disabled:hover:bg-surface"
    >
      <Icon className="h-[15px] w-[15px]" />
    </button>
  );
}

/**
 * The agent's screen picture, asked for every 30 s while the tile is on screen and the tab is
 * visible. Null until the first picture, and when the agent has none to give (the tile is drawn). A
 * failed read keeps the picture there is. When an answer brings the picture the tile already has
 * (the agent's own 30 s had not quite run out), it asks once more 5 s later.
 */
function useScreenThumb(ref: React.RefObject<HTMLElement | null>, vmId: string | undefined, enabled: boolean): string | null {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled || !vmId) return;
    let stopped = false;
    let busy = false;
    let last: string | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // Without an observer (old browsers) the tile counts as on screen; with one, nothing is asked
    // until it says the tile is.
    let inView = typeof IntersectionObserver === "undefined";
    const read = (again = true) => {
      if (busy || stopped || document.visibilityState === "hidden" || !inView) return;
      busy = true;
      clearTimeout(retry);
      orpc.agentStats
        .screen({ vmId })
        .then((v) => {
          if (stopped) return;
          if (v.state === "none") setSrc(null);
          if (v.state !== "ok") return;
          if (again && v.capturedAt !== null && v.capturedAt === last) retry = setTimeout(() => read(false), SCREEN_THUMB_RETRY_MS);
          last = v.capturedAt;
          setSrc(v.src);
        })
        .catch(() => undefined)
        .finally(() => {
          busy = false;
        });
    };
    const el = ref.current;
    const io =
      el && !inView
        ? new IntersectionObserver(([entry]) => {
            const was = inView;
            inView = entry?.isIntersecting ?? true;
            if (inView && !was) read();
          })
        : null;
    if (el) io?.observe(el);
    const onVisible = () => document.visibilityState === "visible" && read();
    document.addEventListener("visibilitychange", onVisible);
    read();
    const t = setInterval(read, SCREEN_THUMB_REFRESH_MS);
    return () => {
      stopped = true;
      clearInterval(t);
      clearTimeout(retry);
      io?.disconnect();
      document.removeEventListener("visibilitychange", onVisible);
      // A picture of a stopped agent, or of another agent, is never shown again.
      setSrc(null);
    };
  }, [ref, vmId, enabled]);
  return enabled ? src : null;
}

/** The agent's CPU and memory, read from the agent while the card is on screen. Nothing is stored. */
function useResources(vmId: string, enabled: boolean): AgentResourcesView | null {
  const [view, setView] = useState<AgentResourcesView | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    const read = () => {
      if (document.visibilityState === "hidden") return;
      orpc.health
        .resources({ vmId })
        .then((v) => !stopped && setView(v))
        .catch(() => !stopped && setView({ state: "unreachable" }));
    };
    read();
    const t = setInterval(read, RESOURCES_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, [vmId, enabled]);
  return enabled ? view : null;
}

function ring(r: number, pct: number, color: string) {
  const c = 2 * Math.PI * r;
  return (
    <>
      <circle cx="16" cy="16" r={r} fill="none" stroke="var(--muted-2)" strokeWidth="3" />
      <circle
        cx="16"
        cy="16"
        r={r}
        fill="none"
        stroke={color}
        strokeWidth="3"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - Math.min(100, Math.max(0, pct)) / 100)}
        transform="rotate(-90 16 16)"
        className="transition-[stroke-dashoffset] duration-700"
      />
    </>
  );
}

/** Two rings, CPU outside and memory inside, with the two numbers beside them (the design's `lv-res`). */
function ResourceChip({ resources, href }: { resources: AgentResourcesView | null; href: string }) {
  const ok = resources?.state === "ok" ? resources : null;
  const cpu = ok?.cpu.usedPct ?? null;
  const memPct = ok?.memory?.usedPct ?? null;
  const memGb = ok?.memory?.totalBytes != null && memPct != null ? (ok.memory.totalBytes * memPct) / 100 / 1024 ** 3 : null;
  const title =
    cpu != null || memPct != null
      ? `CPU ${cpu != null ? `${Math.round(cpu)}%` : "not measured yet"} · memory ${memPct != null ? `${Math.round(memPct)}%` : "not measured yet"}`
      : "CPU and memory";
  return (
    <Link
      href={href}
      title={title}
      aria-label={title}
      data-testid="agent-live-resources"
      className="flex h-8 shrink-0 items-center gap-[7px] rounded-[9px] border border-line bg-surface pr-2 pl-[3px] hover:bg-bg-2"
    >
      <svg viewBox="0 0 32 32" className="block h-[26px] w-[26px]" aria-hidden="true">
        {ring(13, cpu ?? 0, "var(--brand)")}
        {ring(8, memPct ?? 0, "var(--allow)")}
      </svg>
      <span className="flex flex-col text-left text-[10.5px] leading-[1.2] whitespace-nowrap text-ink-2 tabular-nums">
        <span className="flex items-center gap-1">
          <i className="h-[5px] w-[5px] rounded-full bg-brand" />
          {cpu != null ? `${Math.round(cpu)}%` : "–"}
        </span>
        <span className="flex items-center gap-1">
          <i className="h-[5px] w-[5px] rounded-full bg-allow" />
          {memGb != null ? `${memGb.toFixed(1)} GB` : memPct != null ? `${Math.round(memPct)}%` : "–"}
        </span>
      </span>
    </Link>
  );
}
