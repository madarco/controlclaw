"use client";

import { UnpairedCancelled, useUnpairedConfirm } from "@/app/(vm)/components/UnpairedConfirm";
import { AgentDoctorTab } from "@/app/(doctor)/components/AgentDoctorPage";
import { AgentBugReports } from "@/app/(support)/components/AgentBugReports";
import { AgentResourceMeters } from "@/app/(health)/components/AgentResourceMeters";
import { AgentHomeStats } from "@/app/(health)/components/AgentHomeStats";
import { AgentHomeNow } from "./AgentHomeNow";
import { SetupWizard } from "./SetupWizard";
import type { SetupFacts, SetupSkip } from "../lib/setup-wizard";
import { AgentUptime } from "@/app/(health)/components/AgentUptime";
import { AgentSkillsSection } from "@/app/(skills)/components/AgentSkillsSection";
import type { DoctorView } from "@/app/(doctor)/lib/doctor.schema";
import type { AgentHealthView } from "@/app/(health)/lib/health.schema";
import { handleCertificatePending } from "../lib/agent-domain";
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  FolderOpen,
  Loader2,
  MemoryStick,
  MessageSquare,
  OctagonX,
  Package,
  Play,
  Plus,
  Power,
  RotateCw,
  ScrollText,
  ShieldAlert,
  Sparkles,
  Square,
  TerminalSquare,
  Stethoscope,
  Trash2,
  History,
} from "lucide-react";
import { toast } from "sonner";
import { orpc } from "@/lib/orpc.client";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { RefreshButton } from "@/app/(channels)/components/ChannelBits";
import { useAgentUpdateChange } from "./useAgentUpdateChange";
import type { AgentUpdateView } from "../lib/agent-update.schema";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { IDLE_FIREWALL_USD_PER_DAY } from "@/app/(vm)/rpc/vm.schema";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogAction,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import {
  ActionMenu,
  AnchorTabs,
  Card,
  DangerCard,
  DangerRow,
  Disclosure,
  Dot,
  KV,
  KVPair,
  LinkButton,
  Pill,
  Sec,
  StatusLine,
  useHashTab,
  type TabDef,
  type Tone,
} from "@/app/(dashboard)/components/console-ui";
import { ChannelsPanel } from "@/app/(channels)/components/ChannelsPanel";
import { AgentModelPanel } from "@/app/(llm)/components/AgentModelPanel";
import { TailscaleSection } from "@/app/(tailscale)/components/TailscaleSection";
import { MacAppSection } from "@/app/(mac)/components/MacAppSection";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import { AutoUpdatesSoftwareLine } from "@/app/(vm)/components/AutoUpdates";
import { FIREWALL_NOT_REPORTED_LINE, SoftwareRows } from "@/app/(vm)/components/SoftwareRows";
import { UpdateAvailableLine, UpdateConfirmDialog, UpdateControl, UpdateOutcomeLine, UpdateProgressLine, UpdateUnknownReason, offersUpdate } from "@/app/(vm)/components/UpdateBits";
import { isRunningPhase } from "@/app/(vm)/lib/update-lines";
import { SupportAccessPanel } from "@/app/(ssh)/components/SupportAccessPanel";
import { DiskEncryptionPanel } from "@/app/(vm)/components/DiskEncryptionPanel";
import type { DiskStatusView } from "@/app/(vm)/lib/disk.schema";
import type { SshAccessView } from "@/app/(ssh)/lib/ssh.schema";
import type { BoxSoftwareView } from "@/app/(vm)/lib/software.schema";
import type { AgentChannelsView } from "@/app/(channels)/lib/channels.schema";
import { bindingAnswers, failedSlotCredentials, type AgentLlmView } from "@/app/(llm)/lib/llm.schema";
import type { TailscaleView } from "@/app/(tailscale)/lib/tailscale.schema";
import type { MacAppView } from "@/app/(mac)/lib/mac.schema";
import {
  createdLabel,
  machineSizeLabel,
  type AgentSettingsView,
  type AgentTone,
} from "../lib/agent-settings.schema";
import { OPENCLAW_LABEL, setupLine, type OpenClawState } from "./AgentCard";
import { agentLiveStatus, LIVE_PILL_TONE } from "../lib/agent-live";
import { useAgentsLive } from "../lib/use-agents-live";
import { stopLine } from "@/app/(vm)/lib/stop-reason";
import { liveStopReason } from "@/app/(vm)/lib/openclaw-doctor";
import { openClawCanOpen, openClawIsSettling, openClawIsUp, openClawOpenBlockedReason, openClawStateOf } from "../lib/openclaw-state";
import { ResizeDialog } from "./ResizeDialog";
import { DockerBoxPanel } from "@/app/(vm)/components/DockerBoxPanel";
import { AdoptedAgentPanel } from "@/app/(vm)/components/Adoption";
import { HARD_REBOOT_TOAST, HardRebootDialog, RestartMenu } from "@/app/(vm)/components/RestartMenu";
import { canHardReboot } from "@/app/(vm)/lib/hard-reboot";
import { OpenScreenButton } from "./OpenScreenButton";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";
import { AgentMcpOverride } from "@/app/(mcp)/components/AgentMcpOverride";
import { MeetingsSection } from "@/app/(meetings)/components/MeetingsSection";
import { MeetingControlsButton } from "@/app/(meetings)/components/MeetingControlsButton";
import { GrowStorageDialog } from "./GrowStorageDialog";
import type { MeetingsView } from "@/app/(meetings)/lib/meetings.server";
import { AgentTemplateSection } from "@/app/(templates)/components/AgentTemplateCard";
import type { AgentTemplateView } from "@/app/(templates)/lib/template-run.schema";
import { AGENT_TAB_ANCHORS } from "@/app/(dashboard)/lib/console-tabs";

/** Poll cadence: fast while the box is mid-transition or just after a control action. */
const POLL_ACTIVE_MS = 5_000;
const POLL_IDLE_MS = 20_000;
const SETTLE_MS = 60_000;
/** A server reboot takes longer than a service restart to answer again. */
const HARD_REBOOT_SETTLE_MS = 3 * 60_000;

/** Statuses that resolve on their own (cloud-init, /ready, Hetzner power ops). */
// `resizing` is in here for the same reason as the rest: it resolves on its own, and the page
// has to notice when it does without the person reloading.
const TRANSITIONAL = new Set(["creating", "initializing", "starting", "stopping", "deleting", "resizing"]);


/** The console's four tones as the console-ui status tones. */
const DOT_TONE: Record<AgentTone, Tone> = {
  allow: "ok",
  ask: "warn",
  block: "err",
  muted: "neutral",
};

export interface AgentSettingsPanelProps {
  initial: AgentSettingsView;
  channels: AgentChannelsView;
  llm: AgentLlmView;
  /** Whether this agent is on the owner's own Tailscale network. Absent on the demo pages. */
  tailscale?: TailscaleView | null;
  /** Which devices may drive this agent from outside the console (the Mac app). Absent on the demo pages. */
  mac?: MacAppView | null;
  /** Whether this box can update itself, and how a running update is going. */
  update?: AgentUpdateView | null;
  /** Rescue shell access for this box. Null when the page could not read it. */
  ssh?: SshAccessView | null;
  /** This box's encrypted disk. Null when the page could not read it. */
  disk?: DiskStatusView | null;
  /** The template this agent was created from and how applying it went. Absent or null draws nothing. */
  template?: AgentTemplateView | null;
  /** The setup wizard on the Home tab: the agent's facts and the steps skipped in this browser. Null draws nothing. */
  wizard?: { facts: SetupFacts; skipped: Record<string, SetupSkip[]>; canMark: boolean } | null;
  /** Demo pages pass false so nothing calls the RPC. */
  live?: boolean;
  doctor?: DoctorView;
  /** Seed for the OpenClaw process state; live pages learn the real one from the first probe. */
  openClaw?: OpenClawState;
  /** Demo pages only: the Meetings tab's data, instead of reading it when the tab opens. */
  meetings?: MeetingsView;
  /** Demo pages only: the Doctor tab's status rows. */
  health?: AgentHealthView;
}

export function AgentSettingsPanel({
  initial,
  channels,
  llm,
  tailscale = null,
  mac = null,
  update: initialUpdate = null,
  ssh = null,
  disk = null,
  template = null,
  wizard = null,
  live = true,
  doctor,
  openClaw: initialOpenClaw = "unknown",
  meetings,
  health,
}: AgentSettingsPanelProps) {
  const router = useRouter();
  const [vm, setVm] = useState(initial.vm);
  const [openClaw, setOpenClaw] = useState<OpenClawState>(initialOpenClaw);
  const [busy, setBusy] = useState<"open" | "start" | "stop" | "restart" | "hard_reboot" | null>(null);
  const [confirmHardReboot, setConfirmHardReboot] = useState(false);
  const [confirmDestroy, setConfirmDestroy] = useState(false);
  const [typed, setTyped] = useState("");
  const [destroying, setDestroying] = useState(false);
  /**
   * The choice offered when this is the organisation's last agent: keep the firewall running
   * instead of tearing it down with the box. Off by default — an idle firewall costs money — and
   * ignored entirely when other agents remain.
   */
  const [keepFirewall, setKeepFirewall] = useState(false);
  // State, not a ref: the poll effect depends on it, so pressing Start re-arms the fast cadence
  // now instead of when the idle timer already in flight expires.
  const [settleUntil, setSettleUntil] = useState(0);
  const [update, setUpdate] = useState<AgentUpdateView | null>(initialUpdate);
  const [starting, setStarting] = useState(false);
  /**
   * The "are you sure" step. An update reinstalls the box's software as root and restarts OpenClaw,
   * and until T-81 pressing Update did all of that on one click with nothing on screen to say so.
   */
  const [confirmUpdate, setConfirmUpdate] = useState(false);
  const [resizeOpen, setResizeOpen] = useState(false);
  const [storageOpen, setStorageOpen] = useState(false);
  // Counts grows from Add storage, so the disk meter is read again at once after one.
  const [grown, setGrown] = useState(0);
  // Seeded from the page load and refreshed by the /status poll below, so the version follows an
  // in-place update while somebody is watching it happen.
  const [software, setSoftware] = useState<BoxSoftwareView | null>(initial.software);

  const name = vm.displayName || vm.name;
  const machineInfo = vm.machineInfo ?? null;
  const machineSize = machineInfo ? machineSizeLabel(machineInfo) : null;
  // Why it is stopped (docs/features/stop-reasons.md): the server's, or OpenClaw's on a running server.
  const reason = liveStopReason(vm.stopReason);
  const serverStop = vm.status !== "running" && reason?.layer === "server" ? stopLine(reason, { support: initial.supportEmail }) : null;
  const setup = setupLine(vm);
  // The header says what the Agents list says, from the same reads (T-famfix: "Live" here while the
  // list said "Starting" during a model change): the server, the kill switch, why it is stopped,
  // OpenClaw's own state from the poll below, and what it is doing.
  const agentsLive = useAgentsLive(live);
  const status = agentLiveStatus({
    status: vm.status,
    killSwitch: initial.killed ? (initial.killed.state === "failed" ? "failed" : "stopped") : null,
    stopReason: vm.stopReason,
    support: initial.supportEmail,
    unreachable: agentsLive.unreachable.includes(vm.id),
    // As the list passes it: probed only on a running server, "unknown" included.
    openClaw: vm.status === "running" ? openClaw : undefined,
    setupFailed: setup?.tone === "block",
    doing: agentsLive.byVm[vm.id] ? (agentsLive.byVm[vm.id]!.doing ?? null) : undefined,
  });
  const server = { label: status.label, tone: LIVE_PILL_TONE[status.tone] };
  const reachable = vm.status === "running";
  const canManage = initial.canManage;
  // The org's phone number, when it is assigned to this agent: its call history opens from here too.
  const [hasPhone, setHasPhone] = useState(false);
  useEffect(() => {
    if (!canManage) return;
    let live = true;
    orpc.phone
      .get({})
      .then((p) => live && setHasPhone(p.summary.assignment?.vmId === vm.id))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [canManage, vm.id]);

  const refresh = useCallback(async () => {
    if (!live) return;
    try {
      const fresh = await orpc.vm.getVm({ id: vm.id });
      setVm((prev) => ({ ...prev, status: fresh.status, openPending: handleCertificatePending(fresh), ipv4: fresh.ipv4, errorMessage: fresh.errorMessage, machineInfo: fresh.machine ?? prev.machineInfo }));
      if (fresh.status !== "running") {
        // Nothing can be reached on a box that is off, booting or broken; a cached "OpenClaw
        // running" next to a "Paused" pill would be a lie.
        setOpenClaw("unknown");
        return;
      }
    } catch (error) {
      console.error("vm.getVm failed", error);
      return;
    }
    // Both of these are round trips to the box, and neither needs the other's answer. One after
    // the other, a box that has gone quiet costs 15s each and the Software section cannot say so
    // for half a minute.
    await Promise.all([
      (async () => {
        try {
          const res = await orpc.vm.getVmStatus({ id: vm.id });
          setOpenClaw(openClawStateOf(res));
          // Only when the box answered with one. A box mid-update stops answering, and blanking
          // the section then would read as "this agent lost its software".
          if (res.software) setSoftware(res.software);
        } catch {
          // Box unreachable (asleep, still installing): leave the last known state alone.
        }
      })(),
      (async () => {
        try {
          const fresh = await orpc.agentUpdate.get({ vmId: vm.id });
          // The box stops answering in the middle of every update, because the run restarts the
          // agent. Keep what we last knew rather than letting the button and the progress line
          // disappear — but only if we knew anything. The page renders with this read deferred,
          // so `prev` starts out as "not asked yet", and carrying its `supported: false` over a
          // real answer would hide the Update button on a box that does support one.
          // `startedAt` travels with `progress`: the server derives it from the phase the box
          // reported, so an unreachable read carries neither, and keeping the old phase while
          // dropping its start time would make "started 14:32" vanish for the minutes of quiet
          // that are exactly when it is worth reading.
          setUpdate((prev) =>
            fresh.boxRead === "ok" || !prev || prev.boxRead === "deferred"
              ? fresh
              : { ...fresh, supported: prev.supported, progress: prev.progress, startedAt: prev.startedAt, updating: prev.updating },
          );
        } catch {
          // Leave the panel showing whatever it last knew.
        }
      })(),
    ]);
  }, [live, vm.id]);

  const change = useAgentUpdateChange({
    vmId: vm.id,
    live,
    initial: update?.pending ?? null,
    onSettled: () => refresh(),
  });

  /**
   * Updating is not a systemctl round trip like Start or Restart: it returns a change id and the
   * firewall then asks the person for a code, so it does not go through `control()`.
   */
  const startUpdate = async () => {
    setStarting(true);
    try {
      await change.start(() => orpc.agentUpdate.start({ vmId: vm.id }), "Asking your firewall to confirm with you…", { vmId: vm.id });
    } finally {
      setStarting(false);
      // Closed either way. On success the code dialog takes over; on failure the effect below
      // raises the reason as a toast, and leaving this dialog open would hide it.
      setConfirmUpdate(false);
    }
  };

  // `change.start` swallows the failure into `state.error` and leaves `tracking` null, so the code
  // dialog never opens. Without this, pressing Update on a stopped firewall did nothing visible.
  useEffect(() => {
    if (!change.state.error || change.tracking) return;
    toast.error(change.state.error);
    change.setState({ busy: false, error: null, note: null });
  }, [change.state.error, change.tracking]); // eslint-disable-line react-hooks/exhaustive-deps

  // The server's answer, not the phase alone: it also covers the gap between the code being
  // accepted and the box's first report, which is when the Update button must already be dead.
  const running = update?.updating === true || isRunningPhase(update?.progress?.phase);
  const codeChange = change.tracking?.status === "awaiting_code" ? change.tracking : null;

  // Starting, restarting or crashing: read at the fast pace until it lands, whatever the settle window says.
  const openClawSettling = openClawIsSettling(openClaw);
  useEffect(() => {
    if (!live) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const loop = async () => {
      await refresh();
      if (stopped) return;
      const fast = TRANSITIONAL.has(vm.status) || Date.now() < settleUntil || openClawSettling;
      timer = setTimeout(loop, fast ? POLL_ACTIVE_MS : POLL_IDLE_MS);
    };
    timer = setTimeout(loop, 0);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
    // Re-arm when the lifecycle status or the settle deadline changes, so the cadence follows.
  }, [live, refresh, vm.status, settleUntil, openClawSettling]);

  // Open the tab synchronously on the click (browsers only allow window.open inside a user
  // gesture) and point it at the one-shot login link once the server has minted it.
  // Its host's front proxy could not take its port: its pages would be another program's.
  const pagesProblem = vm.docker?.pagesProblem ?? null;
  const handleOpen = async () => {
    const tabWindow = window.open("", "_blank");
    if (tabWindow) tabWindow.opener = null;
    setBusy("open");
    try {
      const { url } = await orpc.vm.openAgent({ id: vm.id });
      if (tabWindow) tabWindow.location.href = url;
      else window.open(url, "_blank", "noopener");
    } catch (error) {
      tabWindow?.close();
      console.error(error);
      toast.error(error instanceof Error ? error.message : "Couldn’t open the agent. Try again.");
    } finally {
      setBusy(null);
    }
  };

  const control = async (action: "start" | "stop" | "restart") => {
    setBusy(action);
    try {
      const res =
        action === "start"
          ? await orpc.vm.startVm({ id: vm.id })
          : action === "stop"
            ? await orpc.vm.stopVm({ id: vm.id })
            : await orpc.vm.restartVm({ id: vm.id });
      // A unit that has just been (re)started is not answering yet: the gateway takes 12-25 s, and
      // the poll that SETTLE_MS speeds up says when it does.
      setOpenClaw(action !== "stop" && res.active ? (action === "start" ? "starting" : "restarting") : openClawStateOf(res));
      setSettleUntil(Date.now() + SETTLE_MS);
      toast.success(
        action === "start" ? "OpenClaw starting…" : action === "stop" ? "OpenClaw stopping…" : "OpenClaw restarting…",
      );
    } catch (error) {
      console.error(error);
      toast.error(error instanceof Error ? error.message : `Could not ${action} OpenClaw. Try again.`);
    } finally {
      setBusy(null);
    }
  };

  /**
   * Reboot the server itself at Hetzner. The box stops answering for a minute or two, so OpenClaw
   * shows as restarting and the poll runs fast until the box answers again.
   */
  const unpaired = useUnpairedConfirm("Go on anyway", vm.name);
  const [confirmPowerOff, setConfirmPowerOff] = useState(false);
  // Shown on the card with the person's name: "Stopped by Jordan, 14 Nov".
  const [powerOffNote, setPowerOffNote] = useState("");
  /**
   * Power the server off at Hetzner. It stays off until someone turns it on (the Doctor tab's check
   * offers Turn on). An agent whose disk is not paired would start again locked, so that is asked first.
   */
  const powerOff = async () => {
    setConfirmPowerOff(false);
    if (!live) {
      toast.success("The server is powering off.");
      return;
    }
    setBusy("hard_reboot");
    try {
      const note = powerOffNote.trim() || undefined;
      await unpaired.run((confirmUnpaired, confirmName) => orpc.vm.pauseVm({ id: vm.id, note, confirmUnpaired, confirmName }));
      setPowerOffNote("");
      toast.success("The server is powering off. Turn it on again from the Doctor tab’s check.");
      router.refresh();
    } catch (error) {
      console.error(error);
      if (!(error instanceof UnpairedCancelled)) toast.error(error instanceof Error ? error.message : "Couldn’t power off the server. Try again.");
    } finally {
      setBusy(null);
    }
  };
  const hardReboot = async () => {
    if (!live) {
      toast.success(HARD_REBOOT_TOAST);
      return;
    }
    setBusy("hard_reboot");
    try {
      await unpaired.run((confirmUnpaired, confirmName) => orpc.vm.hardRebootVm({ id: vm.id, confirmUnpaired, confirmName }));
      setOpenClaw("restarting");
      setSettleUntil(Date.now() + HARD_REBOOT_SETTLE_MS);
      toast.success(HARD_REBOOT_TOAST);
    } catch (error) {
      console.error(error);
      if (!(error instanceof UnpairedCancelled)) toast.error(error instanceof Error ? error.message : "Couldn’t reboot the server. Try again.");
    } finally {
      setBusy(null);
    }
  };

  const destroy = async () => {
    setDestroying(true);
    try {
      const res = await orpc.vm.deleteVm({ id: vm.id, keepFirewall: lastAgent && keepFirewall });
      // With the pre-delete snapshot hook on, the server is imaged before it can be deleted, so the
      // box is on its way out rather than already gone. Saying "destroyed" would be a lie for the
      // few minutes it takes. (`app/(vm)/lib/snapshot-hooks.ts`; the hook is off by default.)
      toast.success(
        "pendingSnapshotId" in res && res.pendingSnapshotId
          ? `Deleting ${name}. It disappears after its final backup.`
          : `${name} deleted.`,
      );
      setConfirmDestroy(false);
      router.push("/dashboard/agents");
      router.refresh();
    } catch (error) {
      console.error(error);
      toast.error(error instanceof Error ? error.message : "Couldn’t delete the agent. Try again.");
      setDestroying(false);
    }
  };

  const openClawStop = vm.status === "running" && reason?.layer === "openclaw" && (openClaw === "inactive" || reason.kind === "doctor") ? stopLine(reason, { support: initial.supportEmail }) : null;
  const openClawMeta = setup ? { text: setup.text, tone: setup.tone } : openClawStop ? { text: openClawStop.label, tone: "ask" as const } : OPENCLAW_LABEL[openClaw];
  const stop = serverStop ?? openClawStop;
  const controlsDisabled = !canManage || !reachable || busy !== null;
  /**
   * Whether starting an update could actually succeed right now. One expression, because the
   * button and the Retry beside the failure line must agree: they call the same thing, and a live
   * Retry next to a dead Update only gets as far as the dialog before the server refuses.
   */
  const canUpdate = update?.supported === true && !controlsDisabled && !starting && !running && !change.tracking;
  // With a brain the firewall stays whatever happens here, so the last agent is not "last" for the
  // firewall's sake: no teardown warning and no keep-firewall choice (docs/plans/gbrain.md §4).
  const lastAgent = initial.agentCount <= 1 && !initial.hasBrain;
  const lastBeforeBrain = initial.agentCount <= 1 && initial.hasBrain;
  // A "needs attention" dot on the Model tab when nothing is answering for this agent yet. The
  // same predicate the agent cards use: a binding the firewall has not reported back on is still
  // a model the box answers with, so it must not raise a warning dot (T-73).
  const hasPrimaryModel = llm.bindings.some((b) => b.role === "primary" && bindingAnswers(b.state));
  // The sign-in or key a slot uses stopped working: the agent cannot answer with it either.
  const modelSignInFailed = failedSlotCredentials(llm).length > 0;
  // A locked disk is the one thing on this page that has to be dealt with before anything else
  // works, so it is never folded away silently.
  const locked = disk?.state === "locked";
  // Storage of its own to grow: an owner or admin, on an agent whose disk is encrypted storage.
  const canAddStorage = canManage && !!disk && disk.state !== "none";

  const [templateNow, setTemplateNow] = useState<AgentTemplateView | null>(template);
  // The setup wizard's to-dos come from the Template tab's view, so marking one there moves it on.
  const wizardFacts = wizard?.facts;
  const wizardAgents = useMemo(() => (wizardFacts ? [{ ...wizardFacts, todo: templateNow?.todo ?? [] }] : []), [wizardFacts, templateNow?.todo]);
  const hasTemplateTab = !!template && (!!template.template || template.choices.length > 0 || template.bundles.length > 0);
  // An agent the organization runs at the limited level (unmanaged mode, docs/plans/byoc.md §7) has no
  // Doctor, meetings, templates, Tailscale or SSH, Mac app, files or backups: those tabs are left out,
  // and its Home tab's adopted panel says what it lacks and why.
  const limited = vm.adopted?.level === "limited";
  const tabs: TabDef[] = [
    { id: "home", label: "Home", flag: locked ? "err" : undefined },
    { id: "model", label: "Model", flag: hasPrimaryModel && !modelSignInFailed ? undefined : "warn" },
    { id: "channels", label: "Channels" },
    ...(limited ? [] : [{ id: "doctor", label: "Doctor" } as TabDef, { id: "meetings", label: "Meetings" } as TabDef]),
    { id: "skills", label: "Skills" },
    // Only when the Template section has something to show: a template, or one an owner can apply.
    ...(hasTemplateTab && !limited ? [{ id: "template", label: "Template", flag: templateNow?.state === "failed" ? ("err" as const) : undefined } as TabDef] : []),
    ...(tailscale && !limited ? [{ id: "tailscale", label: "Tailscale + SSH" } as TabDef] : []),
    ...(mac && !limited ? [{ id: "mac", label: "Mac app", flag: mac.pending.length > 0 ? ("warn" as const) : undefined } as TabDef] : []),
    ...(limited ? [] : [{ id: "files", label: "Files" } as TabDef]),
    ...(ssh && !limited ? [{ id: "support", label: "Support access", flag: ssh.active?.status === "open" ? ("warn" as const) : undefined } as TabDef] : []),
    { id: "danger", label: "Danger zone" },
  ];
  // Only the tabs actually on screen: Tailscale and Support access are not always there, and a
  // fragment naming one that is missing must not leave the page with nothing selected.
  const [tab, selectTab] = useHashTab(
    "home",
    tabs.map((t) => t.id),
    AGENT_TAB_ANCHORS,
  );

  return (
    <div data-testid="agent-settings-panel">
      <Link
        href="/dashboard/agents"
        className="mb-4 inline-flex items-center gap-1.5 text-[13px] font-medium text-ink-2 hover:text-ink"
      >
        <ArrowLeft className="h-[14px] w-[14px]" />
        Agents
      </Link>

      <PageHead
        title={name}
        serifAccent="settings"
        sub={
          <span className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5" data-testid="agent-header">
            <Pill tone={server.tone} testId="agent-status-pill">
              {server.label}
            </Pill>
            {!vm.secured && <Pill tone="ask">Unsecured box</Pill>}
            {vm.devBuild && (
              <Pill tone="ask" testId="agent-dev-build-pill" title={`Dev build · ${vm.devBuild.repo} · ${vm.devBuild.branch}`}>
                Dev build · {vm.devBuild.repo} · {vm.devBuild.branch}
              </Pill>
            )}
            {vm.adopted ? (
              // No name of ours points at a machine the organization runs (byoc.md §8): where its
              // firewall reaches it instead.
              <span className="min-w-0 max-w-full truncate font-mono text-[13px] text-ink-2" data-testid="agent-hostname">
                {vm.adopted.agentAddr ? `Your machine · ${vm.adopted.agentAddr}` : "Your machine"}
              </span>
            ) : (
              <a
                href={vm.pagesOrigin ?? `https://${vm.hostname}`}
                target="_blank"
                rel="noreferrer noopener"
                className="min-w-0 max-w-full truncate font-mono text-[13px] text-ink-2 underline underline-offset-2 hover:text-ink"
                data-testid="agent-hostname"
              >
                {vm.hostname}
              </a>
            )}
            {vm.pendingRequests > 0 && (
              <Link
                href="/dashboard/requests"
                data-testid="agent-pending-requests"
                className="inline-flex h-[26px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-ask-border bg-ask-soft px-2.5 text-[12px] font-semibold text-ask-fg hover:bg-ask-soft/80"
              >
                <ShieldAlert className="h-3.5 w-3.5" />
                {vm.pendingRequests} {vm.pendingRequests === 1 ? "approval" : "approvals"}
              </Link>
            )}
          </span>
        }
        actions={
          <>
            {/* The agent's screen, meetings and files are the box's own pages, which a limited agent has none of. */}
            {limited ? null : (
              <>
                {/* The agent's screen, in a tab of its own on the box (OpenScreenButton): nothing frames it. */}
                <OpenScreenButton vmId={vm.id} variant="outline" disabled={!reachable} data-testid="agent-browser-link" aria-label="Watch the agent’s screen">
                  <span className="max-sm:sr-only">Watch</span>
                </OpenScreenButton>
                <MeetingControlsButton vmId={vm.id} canManage={canManage} running={reachable} live={live} header testId="agent-meeting" />
                <Button asChild variant="outline" aria-label="Open the agent’s files">
                  <Link href={`/dashboard/agents/${vm.id}/files`} data-testid="agent-files-link">
                    <FolderOpen className="h-4 w-4" />
                    <span className="max-sm:sr-only">Files</span>
                  </Link>
                </Button>
              </>
            )}
            <ActionMenu
              size="default"
              data-testid="agent-more"
              items={[
                { icon: RotateCw, label: "Restart OpenClaw", onClick: () => void control("restart"), disabled: controlsDisabled, "data-testid": "agent-more-restart" },
                openClawIsUp(openClaw)
                  ? { icon: Square, label: "Stop OpenClaw", onClick: () => void control("stop"), disabled: controlsDisabled, "data-testid": "agent-more-stop" }
                  : { icon: Play, label: "Start OpenClaw", onClick: () => void control("start"), disabled: controlsDisabled, "data-testid": "agent-more-start" },
                // A machine the organization runs has no server of ours to reboot (byoc.md §10).
                ...(vm.adopted
                  ? []
                  : [
                      {
                        icon: Power,
                        label: "Hard reboot",
                        sub: vm.docker ? "Restarts its container" : "Reboots the server at Hetzner",
                        onClick: () => setConfirmHardReboot(true),
                        disabled: !canManage || busy !== null || !canHardReboot(vm.status),
                        "data-testid": "agent-more-hard-reboot",
                      },
                    ]),
                "-",
                ...(limited ? [] : [{ icon: ScrollText, label: "Logs", href: `/dashboard/agents/${vm.id}/logs`, "data-testid": "agent-logs-link" }]),
                ...(hasPhone
                  ? [
                      {
                        icon: History,
                        label: "Call history",
                        onClick: () => void openInNewTab(() => orpc.phone.openHistory({ vmId: vm.id }), "Couldn’t open the call history"),
                        "data-testid": "agent-calls-link",
                      },
                    ]
                  : []),
                ...(limited
                  ? []
                  : [
                      { icon: Stethoscope, label: "Doctor", onClick: () => selectTab("doctor"), "data-testid": "agent-doctor-link" },
                      { icon: Archive, label: "Backups", href: `/dashboard/agents/${vm.id}/backups`, "data-testid": "agent-backups-link" },
                    ]),
                // No server of ours to power off on a machine the organization runs (byoc.md §10).
                ...(canManage && vm.status === "running" && !vm.adopted
                  ? [
                      "-" as const,
                      { icon: Power, label: "Power off", sub: "Stays off until someone turns it on", danger: true, onClick: () => setConfirmPowerOff(true), disabled: busy !== null, "data-testid": "agent-more-power-off" },
                    ]
                  : []),
              ]}
            />
            <Button
              variant="brand"
              onClick={handleOpen}
              disabled={!reachable || vm.openPending || busy !== null || !openClawCanOpen(openClaw) || !!pagesProblem}
              title={pagesProblem ?? (vm.openPending ? "Your agent is ready. Chat opens once its public address has a certificate." : reachable ? openClawOpenBlockedReason(openClaw) : "Start the agent to chat with it")}
              data-testid="agent-open"
            >
              {busy === "open" ? <Loader2 className="h-4 w-4 animate-spin" /> : <MessageSquare className="h-4 w-4" />}
              Chat
            </Button>
          </>
        }
      />

      {/* The emergency stop, above everything else on the page: it is why half of what is below
          will not work, and it is the first thing anyone opening this page needs to be told
          (docs/features/kill-switch.md). */}
      {initial.killed ? (
        <div
          className={cn(
            "mb-4 flex flex-wrap items-start gap-3 rounded-[14px] border px-4 py-3 text-[13px]",
            initial.killed.state === "failed" ? "border-ask-border bg-ask-soft text-ask-fg" : "border-block-border bg-block-soft text-block-fg",
          )}
          data-testid="agent-killed-notice"
        >
          <OctagonX className="mt-0.5 h-[16px] w-[16px] shrink-0" />
          <div className="min-w-[14rem] flex-1">
            <div className="font-semibold">{initial.killed.state === "failed" ? "Couldn’t be stopped" : "Stopped by kill switch"}</div>
            <p className="mt-1 max-w-[70ch]">
              {initial.killed.state === "failed"
                ? "Someone turned on the emergency stop, but it didn’t take effect, so this agent is still running. Try again from the octagon in the top bar."
                : null}
              {initial.killed.state === "failed" ? null : initial.killed.source === "org" ? "Every agent in this organization was stopped" : "This agent was stopped"}
              {initial.killed.by ? ` by ${initial.killed.by}` : ""}
              {initial.killed.at ? (
                <>
                  {" "}
                  <RelativeTime date={initial.killed.at} />
                </>
              ) : null}

              {initial.killed.state === "failed" ? null : (
                <>
                  . It can reach nothing: no model calls, no web, no channels.
                  {initial.killed.openclawStopped ? " OpenClaw is stopped." : " OpenClaw would not stop, and your firewall keeps trying."}
                  {initial.killed.enforcement === "cloud_firewall"
                    ? " Your firewall couldn’t be reached, so its cloud provider blocks the agent instead."
                    : ""}
                </>
              )}
            </p>
          </div>
        </div>
      ) : null}

      {/* While an update runs, or after one failed: under the header and the kill-switch notice, so every tab shows it. */}
      <UpdateProgressLine
        progress={update?.progress}
        startedAt={update?.startedAt}
        updating={update?.updating}
        installed={software}
        available={update?.available}
        failedFallback="The update didn’t finish. Check the agent’s logs."
        // Retry re-opens the same question rather than starting straight away: a run that just
        // failed is exactly when somebody wants to read the consequences again. Gated on exactly
        // what the Update button is gated on, so a live Retry never sits next to a dead Update.
        onRetry={canUpdate ? () => setConfirmUpdate(true) : undefined}
        className="-mt-1 mb-4"
        testId="agent-update-progress"
      />

      <AnchorTabs tabs={tabs} active={tab} onSelect={selectTab} data-testid="agent-tabs" data-tour="agent-tabs" />

      {tab === "home" ? (
        <>
          {stop ? (
            <div className="mt-[18px]">
              <StatusLine
                tone={stop.unexpected ? "err" : "neutral"}
                data-testid="agent-stop-line"
                right={
                  stop.action === "doctor" ? (
                    <Button size="sm" variant="outline" onClick={() => selectTab("doctor")} data-testid="agent-stop-doctor">
                      Open Doctor
                    </Button>
                  ) : stop.action === "billing" ? (
                    <Button asChild size="sm" variant="outline">
                      <Link href="/settings/billing" data-testid="agent-stop-billing">
                        Billing
                      </Link>
                    </Button>
                  ) : undefined
                }
              >
                {stop.detail}
              </StatusLine>
            </div>
          ) : null}
          {vm.status === "error" && vm.errorMessage ? (
            <div className="mt-[18px]">
              <StatusLine tone="err" data-testid="agent-error-line">
                {vm.errorMessage}
              </StatusLine>
            </div>
          ) : null}

          {/* The next setup step. Built again from the Template tab's list, so marking a to-do there moves it on. */}
          {wizard ? (
            <SetupWizard
              variant="compact"
              agents={wizardAgents}
              skipped={wizard.skipped}
              canMark={wizard.canMark}
              onMarked={setTemplateNow}
              className="mt-[18px]"
            />
          ) : null}

          {/* Console v3 slots (docs/plans/console-v3.md): the screen and Doing now, the stat cards and
              timeline, then Last actions, as the design orders them. */}
          {pagesProblem ? (
            <div className="mt-[18px] flex items-start gap-2 rounded-[12px] border border-block-border bg-block-soft px-3.5 py-2.5 text-[13px] text-block-fg" role="alert" data-testid="agent-pages-problem">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="min-w-0 break-words">
                Chat, Screen and Files can’t open. {pagesProblem}
              </span>
            </div>
          ) : null}
          <AgentHomeNow part="now" vmId={vm.id} name={name} reachable={reachable} limited={vm.adopted?.level === "limited"} pairing={vm.adopted?.pairing === true} />
          <AgentHomeStats vmId={vm.id} reachable={reachable} />
          <AgentHomeNow part="actions" vmId={vm.id} name={name} reachable={reachable} limited={vm.adopted?.level === "limited"} />

          <AgentResourceMeters vmId={vm.id} on={reachable} className="mt-[18px]" reload={grown} />

          {/* Which build this agent — and the firewall everything it does goes through — is on.
              Read-only, and visible to every role that can open this page. */}
          <Sec
            id="software"
            icon={Package}
            title="Software"
            sub="The software on this agent and firewall"
            data-testid="agent-section-software"
            // Whether this box can update itself is the box's own word, and the page no longer
            // waits for it. `supported` first, so a box that already said yes keeps its button
            // while it is quiet mid-update — that is the whole point of `boxRead` being separate.
            right={
              update?.supported ? (
                <UpdateControl
                  available={update.available}
                  offer={offersUpdate(update, running)}
                  running={running}
                  spinning={starting || running}
                  disabled={!canUpdate}
                  onClick={() => setConfirmUpdate(true)}
                  testId="agent-update"
                  lineTestId="agent-update-available"
                />
              ) : update?.boxRead === "deferred" && reachable ? (
                <span className="flex items-center gap-1.5 text-[12.5px] text-ink-2" data-testid="agent-update-checking">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Checking…
                </span>
              ) : update?.boxRead === "unreachable" && reachable ? (
                <RefreshButton onRefresh={refresh} label="Try again" testId="agent-update-retry" />
              ) : null
            }
          >
            {update?.offReason ? (
              <p className="mt-0 mb-3 text-[13px] text-ink-2" data-testid="agent-update-off">
                {update.offReason}
              </p>
            ) : null}
            <UpdateUnknownReason
              available={update?.available}
              running={running}
              className="mb-3"
              testId="agent-update-unknown"
            />
            <UpdateOutcomeLine outcome={update?.outcome} running={running} className="mb-3" testId="agent-update-outcome" />
            {canManage ? <AutoUpdatesSoftwareLine live={live} /> : null}
            <Card className="grid gap-5 p-5 sm:grid-cols-2">
              <SoftwareRows
                title={name}
                software={software}
                machine={initial.machine}
                versionLabel="Agent software"
                version={update?.available?.fromVersion}
                showOpenClaw
                testId="agent-software"
              />
              {initial.firewall ? (
                <SoftwareRows
                  title="Your firewall"
                  software={initial.firewall.software}
                  machine={initial.firewall.machine}
                  machineEmptyLine={FIREWALL_NOT_REPORTED_LINE}
                  versionLabel="Firewall software"
                  version={initial.firewall.available?.fromVersion}
                  testId="agent-firewall-software"
                  action={
                    // The firewall updates from its own page, so this says whether it needs to and
                    // points there rather than offering a button that does not belong here.
                    <span className="flex flex-wrap items-center justify-end gap-x-2.5 gap-y-1">
                      <UpdateAvailableLine
                        available={initial.firewall.available}
                        running={false}
                        testId="agent-firewall-update-available"
                      />
                      <LinkButton href="/dashboard/firewall" data-testid="agent-firewall-software-link">
                        Firewall →
                      </LinkButton>
                    </span>
                  }
                />
              ) : (
                // No firewall box at all. "Not reported" would be the wrong answer here: there is
                // nothing to report from, not a box too old to say.
                <div data-testid="agent-firewall-software-none">
                  <div className="text-[14px] font-semibold text-ink">Your firewall</div>
                  <p className="mt-2 max-w-[70ch] text-[13px] text-ink-2">
                    Your organization has no firewall box yet, so there is no version to show.
                  </p>
                </div>
              )}
            </Card>
          </Sec>

          <AgentMcpOverride vmId={vm.id} live={live} className="mt-9" />

          <Sec
            title="Machine"
            data-testid="agent-machine-card"
            right={
              canManage && !vm.adopted && !vm.docker ? (
                <span className="flex flex-wrap items-center gap-2">
                  {canAddStorage ? (
                    <Button variant="ghost" size="sm" onClick={() => setStorageOpen(true)} data-testid="agent-add-storage">
                      <Plus className="h-3.5 w-3.5" />
                      Add storage
                    </Button>
                  ) : null}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setResizeOpen(true)}
                    disabled={vm.status !== "running"}
                    data-testid="agent-resize-open"
                  >
                    <MemoryStick className="h-3.5 w-3.5" />
                    Change size
                  </Button>
                </span>
              ) : null
            }
          >
            {vm.adopted ? <AdoptedAgentPanel adopted={vm.adopted} vmId={vm.id} name={name} canManage={canManage} live={live} /> : null}
            {vm.docker ? (
              <DockerBoxPanel vmId={vm.id} memoryGb={vm.docker.memoryGb} dockerInside={vm.docker.dockerInside} canManage={canManage} demo={!live} egressPendingSince={vm.docker.egressPendingSince} egressPendingWhy={vm.docker.egressPendingWhy} />
            ) : null}
            {/* OpenClaw itself: whether it runs, and the controls that start, stop or restart it. */}
            <Card className="flex flex-wrap items-center gap-2 px-5 py-3.5" data-testid="agent-openclaw-card">
              <span
                className={cn("mr-auto min-w-0 text-[13.5px]", setup?.tone === "block" ? "text-block-fg" : "text-ink-2")}
                data-testid="agent-openclaw-line"
              >
                <Dot tone={DOT_TONE[openClawMeta.tone]}>{openClawMeta.text}</Dot>
              </span>
              {openClaw === "crashing" || openClaw === "unknown" ? (
                <Button size="sm" variant="outline" onClick={() => selectTab("doctor")} data-testid="agent-openclaw-doctor">
                  <Stethoscope className="h-3.5 w-3.5" />
                  Doctor
                </Button>
              ) : null}
              {openClawIsUp(openClaw) ? (
                <Button size="sm" variant="outline" disabled={controlsDisabled} onClick={() => control("stop")} data-testid="agent-stop">
                  {busy === "stop" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Square className="h-3.5 w-3.5" />}
                  Stop
                </Button>
              ) : (
                <Button size="sm" disabled={controlsDisabled} onClick={() => control("start")} data-testid="agent-start">
                  {busy === "start" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                  Start
                </Button>
              )}
              <RestartMenu
                onRestart={() => void control("restart")}
                restartDisabled={controlsDisabled}
                busy={busy === "restart" || busy === "hard_reboot"}
                onHardReboot={() => setConfirmHardReboot(true)}
                hardRebootDisabled={!!vm.adopted || !canManage || busy !== null || !canHardReboot(vm.status)}
                onPowerOff={!vm.adopted && canManage && busy === null && vm.status === "running" ? () => setConfirmPowerOff(true) : undefined}
                testId="agent-restart"
              />
            </Card>
            {vm.status === "resizing" ? (
              <StatusLine tone="neutral" data-testid="agent-resizing-line">
                Resizing: back in a few minutes. Your agent shuts down cleanly, changes size and starts again on its own.
                Nothing on the disk changes.
              </StatusLine>
            ) : null}
            <Card className="p-5">
              <KVPair>
                <KV
                  data-testid="agent-machine-info"
                  rows={[
                    // Where it runs and on what (app/(vm)/lib/machine-info.ts). A fact the console
                    // does not know has no line.
                    machineInfo?.where ? ["Runs on", machineInfo.where] : null,
                    machineInfo?.os ? ["System", machineInfo.os] : null,
                    machineInfo?.arch ? ["Architecture", machineInfo.arch] : null,
                    machineSize ? ["Size", machineSize] : null,
                    ["Uptime", <AgentUptime key="u" vmId={vm.id} />],
                    ["Created", createdLabel(vm.createdAt)],
                  ]}
                />
                <KV
                  rows={[
                    ["Address", vm.adopted ? (vm.adopted.agentAddr ?? "Your machine") : vm.hostname, true],
                    ["Handle", vm.name, true],
                    [
                      "Backups",
                      <LinkButton key="b" href={`/dashboard/agents/${vm.id}/backups`}>
                        Daily · View backups
                      </LinkButton>,
                    ],
                  ]}
                />
              </KVPair>
            </Card>
            {/* No encrypted disk in Docker (docs/features/docker-agents.md): its disk is the host's. */}
            {disk && !vm.docker ? (
              // `id="disk"` is where the cards' "Disk locked" pill lands.
              <div id="disk" className="scroll-mt-4">
                <Disclosure
                  title="Encrypted disk"
                  meta={locked ? "Locked: needs you" : undefined}
                  defaultOpen={locked}
                  data-testid="agent-section-disk"
                >
                  <p className="mb-3 max-w-[70ch] text-[13px] text-ink-2">
                    Your data on this box is in an encrypted container. The encryption key requires the firewall or at least
                    another box to open
                  </p>
                  <DiskEncryptionPanel initial={disk} vmId={initial.vm.id} live={live} />
                </Disclosure>
              </div>
            ) : null}
          </Sec>
        </>
      ) : null}

      {tab === "doctor" ? <AgentDoctorTab vmId={vm.id} name={vm.name} canManage={initial.canManage} live={live} initial={doctor} health={health} /> : null}
      {/* Owners and admins: an agent's words, which members do not read (docs/features/bug-reports.md). */}
      {tab === "doctor" && canManage ? <AgentBugReports vmId={vm.id} live={live} initial={live ? undefined : []} /> : null}

      {tab === "meetings" ? <MeetingsSection vmId={vm.id} canManage={canManage} running={reachable} live={live} initial={meetings} openclaw={software?.openclaw} reportedOff={software?.meetingsOff} /> : null}
      {tab === "skills" && live ? <AgentSkillsSection vmId={vm.id} canManage={canManage} adopted={!!vm.adopted} /> : null}
      {/* Mounted while the page is open, not only while its tab is: it keeps polling an apply in
          progress, and the tab's dot follows what it learns. */}
      {hasTemplateTab ? (
        <div hidden={tab !== "template"}>
          {/* Given the page's latest view, so a to-do marked in the setup wizard shows here too. */}
          <AgentTemplateSection vmId={vm.id} agentName={name} initial={templateNow ?? template} live={live} onView={setTemplateNow} />
        </div>
      ) : null}
      {tab === "model" ? (
        <Sec
          id="model"
          icon={Sparkles}
          title="Model"
          sub="The AI model that answers for this agent. You set up providers once for your whole organization."
          data-testid="agent-section-model"
          right={
            <LinkButton href={`/dashboard/agents/${vm.id}/model`} data-testid="agent-model-link">
              Model page →
            </LinkButton>
          }
        >
          <AgentModelPanel initial={llm} live={live} />
        </Sec>
      ) : null}

      {tab === "channels" ? (
        <Sec
          id="channels"
          icon={MessageSquare}
          title="Channels"
          sub="Where people can message this agent. Each channel connects to one agent at a time. Your firewall stores the tokens, not ControlClaw. After you approve someone, every change needs a code sent to them."
          data-testid="agent-section-channels"
          right={
            <LinkButton href={`/dashboard/agents/${vm.id}/channels`} data-testid="agent-channels-link">
              Channels page →
            </LinkButton>
          }
        >
          <ChannelsPanel initial={channels} live={live} />
          {canManage && <Link href={`/dashboard/integrations/agentmail?vmId=${encodeURIComponent(initial.vm.id)}`} className="mt-4 inline-block text-sm font-medium text-brand-ink underline">Email: give this agent an inbox</Link>}
          {canManage && (
            <Link
              href={`/dashboard/integrations/phone?vmId=${encodeURIComponent(initial.vm.id)}`}
              className="ml-4 mt-4 inline-block text-sm font-medium text-brand-ink underline"
            >
              Phone: assign a Twilio number
            </Link>
          )}
        </Sec>
      ) : null}

      {tab === "tailscale" && tailscale ? <TailscaleSection initial={tailscale} live={live} /> : null}
      {tab === "mac" && mac ? <MacAppSection initial={mac} live={live} /> : null}

      {tab === "files" ? (
        <Sec
          id="files"
          icon={FolderOpen}
          title="Files"
          sub="The agent’s home folder: what it wrote, what you gave it, and its OpenClaw settings. Your browser reads it directly from the agent, so no file passes through ControlClaw."
          data-testid="agent-section-files"
          right={
            <Button asChild variant="outline" size="sm">
              <Link href={`/dashboard/agents/${vm.id}/files`} data-testid="agent-files-section-link">
                <FolderOpen className="h-3.5 w-3.5" />
                Open files
              </Link>
            </Button>
          }
        >
          <p className="text-[13px] text-ink-2" data-testid="agent-files-section-line">
            Every member can browse, preview and download. Owners and admins can also edit, upload, rename and delete.
          </p>
        </Sec>
      ) : null}

      {/* Rescue shell access. Its own tab rather than a row in Danger zone: granting it is a
          normal thing to do when something is broken, and burying it would make the honest copy
          about what a session can see harder to find, not easier. */}
      {tab === "support" && ssh ? (
        <Sec
          id="shell-access"
          icon={TerminalSquare}
          title="Support access"
          sub="No one at ControlClaw can access this agent unless you allow it. You choose how long, confirm with a code, and access ends automatically."
          data-testid="agent-section-shell-access"
        >
          <SupportAccessPanel initial={ssh} live={live} />
        </Sec>
      ) : null}

      {tab === "danger" ? (
        <Sec id="danger" title="Danger zone" data-testid="agent-danger-zone">
          <DangerCard>
            <DangerRow
              title="Stop OpenClaw"
              action={
                <Button
                  size="sm"
                  variant="outline"
                  disabled={controlsDisabled || openClaw === "inactive"}
                  onClick={() => control("stop")}
                  data-testid="agent-danger-stop"
                >
                  <Square className="h-3.5 w-3.5" />
                  Stop OpenClaw
                </Button>
              }
            >
              The agent stops answering everywhere. Its machine and files are kept, and you can start it again any time.
            </DangerRow>
            <DangerRow
              title="Delete this agent"
              action={
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={!canManage || destroying}
                  onClick={() => {
                    setTyped("");
                    setKeepFirewall(false);
                    setConfirmDestroy(true);
                  }}
                  data-testid="agent-destroy"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Delete agent
                </Button>
              }
            >
              {vm.adopted
                ? "Removes this agent from ControlClaw and from its firewall. Your machine and OpenClaw stay as they are: run controlclaw disconnect on it to undo the connection."
                : "Deletes the machine and everything on it: the OpenClaw gateway token, every channel token and any credential added on the box. This can’t be undone."}
            </DangerRow>
          </DangerCard>
        </Sec>
      ) : null}

      {unpaired.dialog}
      <AlertDialog open={confirmPowerOff} onOpenChange={setConfirmPowerOff}>
        <AlertDialogContent data-testid="agent-power-off-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle className="[overflow-wrap:anywhere]">Power off {name}’s server?</AlertDialogTitle>
            <AlertDialogDescription>
              The agent stops answering everywhere until you turn its server on again from the check on its Doctor tab.
              Nothing on it is lost. To stop the agent but keep the server on, use Stop.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <label className="flex flex-col gap-1.5 text-[13px] font-medium text-ink">
            Note (optional)
            <Input
              value={powerOffNote}
              onChange={(e) => setPowerOffNote(e.target.value)}
              maxLength={200}
              placeholder="Why it is off, for the others"
              data-testid="agent-power-off-note"
            />
          </label>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void powerOff();
              }}
              data-testid="agent-power-off-confirm"
            >
              Power off
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <HardRebootDialog open={confirmHardReboot} onOpenChange={setConfirmHardReboot} name={name} onConfirm={() => void hardReboot()} testId="agent-hard-reboot-confirm" />

      <AlertDialog open={confirmDestroy} onOpenChange={(open) => !open && !destroying && setConfirmDestroy(false)}>
        <AlertDialogContent data-testid="agent-destroy-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {name}?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                {vm.adopted ? (
                  // An agent on the organization's own machine (docs/plans/byoc.md): there is no machine of
                  // ours to delete, and its firewall is the organization's, which stays.
                  <p>
                    This removes the agent from ControlClaw and its firewall forgets it, so its traffic is no longer let
                    through. Your machine, OpenClaw and its data stay as they are: run controlclaw disconnect on the
                    machine to undo the connection.
                  </p>
                ) : (
                  <p>
                    This deletes the machine and everything on it: the OpenClaw gateway token, every channel token and any
                    credential added on the box. Backups already taken are kept, and you can start a new agent from one.
                    This can’t be undone.
                  </p>
                )}
                {!vm.adopted && lastBeforeBrain && (
                  <p data-testid="agent-destroy-last-brain">
                    This is your last agent. Your organization’s firewall stays up, because your brain (your agents’ shared memory) needs it.
                  </p>
                )}
                {!vm.adopted && lastAgent && (
                  <p data-testid="agent-destroy-last">
                    This is your last agent, so ControlClaw also deletes your organization’s firewall box unless you keep it.
                    You keep your site rules either way.
                  </p>
                )}
                {!vm.adopted && lastAgent && (
                  <label
                    className="flex cursor-pointer items-start gap-2.5 rounded-[10px] border border-line bg-bg-2 px-3.5 py-3 text-[13px] text-ink-2"
                    data-testid="agent-destroy-keep-firewall-label"
                  >
                    <Checkbox
                      checked={keepFirewall}
                      onCheckedChange={(v) => setKeepFirewall(v === true)}
                      disabled={destroying}
                      className="mt-0.5"
                      data-testid="agent-destroy-keep-firewall"
                    />
                    <span>
                      <strong className="text-ink">Keep my firewall running.</strong> It stores your channel tokens, your
                      model keys and the certificate authority your agents trust. A new firewall starts without them, so
                      keeping this one lets your next agent continue where this one stopped.{" "}
                      {vm.docker ? (
                        // A firewall in Docker costs nothing of ours: it runs on the owner's server.
                        <>It keeps running on your Docker server; you can delete it any time from the Firewall page.</>
                      ) : (
                        <>
                          An idle firewall costs <strong className="text-ink">${IDLE_FIREWALL_USD_PER_DAY} a day</strong>; you can delete it any
                          time from the Firewall page.
                        </>
                      )}
                    </span>
                  </label>
                )}
                <p>
                  Type <span className="font-mono font-semibold text-ink">{name}</span> to confirm.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Input
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder={name}
            autoComplete="off"
            disabled={destroying}
            data-testid="agent-destroy-confirm-input"
          />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={destroying}>Cancel</AlertDialogCancel>
            {/* Not AlertDialogAction: that closes the dialog on click, which would hide the spinner. */}
            {/* The shared disabled style is only a brightness nudge; on a red button that still
                reads as "press me", so dim it explicitly until the name matches. */}
            <Button
              variant="destructive"
              className="disabled:opacity-50"
              disabled={typed !== name || destroying}
              onClick={destroy}
              data-testid="agent-destroy-submit"
            >
              {destroying ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
              Delete agent
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Two steps, in this order: what it will do to the agent, then the code that proves the
          request came from a person. The second is the security boundary; the first is the one that
          was missing, and the reason somebody pressed Update and watched their agent go quiet for
          minutes with nothing on screen. */}
      <UpdateConfirmDialog
        open={confirmUpdate}
        busy={starting}
        onConfirm={() => void startUpdate()}
        onCancel={() => setConfirmUpdate(false)}
        available={update?.available}
        testId="agent-update-confirm"
        copy={{
          title: `Update ${name}?`,
          lines: vm.adopted
            ? [
                // An agent on the organization's own machine (byoc.md): its host's update unit
                // replaces ControlClaw's agent with the signed release the console names; OpenClaw is not touched.
                <>
                  {/* The release, named as the code's message names it (F9). */}
                  Your machine installs{" "}
                  {update?.available?.toVersion ? (
                    <>
                      release <strong className="text-ink">{update.available.toVersion}</strong> of ControlClaw&rsquo;s agent, signed,
                    </>
                  ) : (
                    <>the current signed release of ControlClaw&rsquo;s agent</>
                  )}{" "}
                  and restarts it. It takes <strong className="text-ink">a minute or two</strong>.
                </>,
                <>OpenClaw is not updated: update it the way you installed it.</>,
                <>
                  Your firewall sends a 6-digit code over a channel you already use. The update starts only after you enter it. While nobody is set to get codes, it starts at once.
                </>,
              ]
            : [
            <>
              This reinstalls the agent’s software from scratch with the current release of OpenClaw. It takes{" "}
              <strong className="text-ink">a few minutes</strong>.
            </>,
            <>
              OpenClaw restarts at the end, so <strong className="text-ink">chats pause</strong> while it runs and a reply in
              progress is lost. Conversations and approvals are kept.
            </>,
            <>
              Your firewall sends a 6-digit code over a channel you already use. The update starts only after you enter it. While nobody is set to get codes, it starts at once.
            </>,
              ],
          action: "Update agent",
        }}
      />
      {/* An update runs new code as root on the box, so it takes the same confirmation a channel
          token does: a code the firewall sends over the agent's own channel. */}
      <ConfirmCodeDialog change={codeChange} state={change.state} onSubmit={change.confirm} onCancel={() => void change.cancel()} />

      {/* Changing the machine's memory. No confirmation code: a resize touches no key, no channel
          and no code on the box, so there is nothing for one to protect. What it does cost is a few
          minutes offline and a different monthly bill, and the dialog's second step says both. */}
      {canAddStorage ? <GrowStorageDialog vmId={vm.id} open={storageOpen} onOpenChange={setStorageOpen} onGrown={() => setGrown((n) => n + 1)} /> : null}
      <ResizeDialog
        name={vm.name}
        vmId={vm.id}
        open={resizeOpen}
        onOpenChange={setResizeOpen}
        onStarted={() => {
          setVm((v) => ({ ...v, status: "resizing" }));
          setSettleUntil(Date.now() + SETTLE_MS);
        }}
      />
    </div>
  );
}
