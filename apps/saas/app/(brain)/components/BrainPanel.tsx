"use client";

import { useSession } from "@/lib/auth.client";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { BookOpen, Brain, Cpu, ExternalLink, Loader2, Play, Square, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { ActionMenu, AnchorTabs, Card, DangerCard, DangerRow, Disclosure, EmptyState, KV, Pill, Sec, useHashTab } from "@/app/(dashboard)/components/console-ui";
import { StatusHero, type HeroTone } from "@/app/(dashboard)/components/StatusHero";
import type { FirewallHeadingTone } from "@/app/(mitm)/components/FirewallStatusHeader";
import { DiskEncryptionPanel } from "@/app/(vm)/components/DiskEncryptionPanel";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";
import { formatBytes } from "@/app/(health)/lib/health-rules";
import { HARD_REBOOT_TOAST, HardRebootDialog, RestartMenu } from "@/app/(vm)/components/RestartMenu";
import { BrainAgentsCard } from "./BrainAgentsCard";
import { BrainUpdateCard } from "./BrainUpdateCard";
import { BrainTrialDialog, type BrainTrialPayError } from "./BrainTrialDialog";
import type { TrialCharge } from "@/lib/billing/types";
import { BrainModelCard } from "./BrainModelCard";
import { ResizeDialog } from "@/app/(agents)/components/ResizeDialog";
import { BackupsPanel } from "@/app/(backups)/components/BackupsPanel";
import type { AgentBackupsView } from "@/app/(backups)/lib/backups.schema";
import type { AgentUpdateView } from "@/app/(agents)/lib/agent-update.schema";
import type { DiskStatusView } from "@/app/(vm)/lib/disk.schema";
import type { BrainAction, BrainSizeId, BrainView } from "../lib/brain.schema";
import { emptyOverview, type BrainOverviewView } from "../lib/brain-stats";
import { BRAIN_TAB_ANCHORS, BRAIN_TABS } from "../lib/brain-tabs";
import { BrainOverview, ago, useBrainOverview } from "@controlclaw/console-ui/brain";
import { PageHelpState } from "@/app/(tour)/components/PageHelp";

/**
 * The Brain page (docs/plans/gbrain.md §7): create the organization's brain, see whether it is up,
 * open GBrain's own admin page, start / stop / restart it, choose which agents use it, open its disk
 * when it is locked, and delete it.
 *
 * Console v3 (docs/plans/console-v3.md, unit 5): a hero ("Remembering N pages"), then three tabs.
 * Overview has the counts (docs/plans/brain-overview-charts.md), Agents the connected agents with
 * what each searched and saved, Settings the machine, software, backups, disk and Delete. Old links
 * to `#disk` and `#backups` open Settings.
 *
 * `live={false}` (the demo) renders the given state and never calls the server.
 */

/** While something is changing, poll quickly; otherwise every 20 s. */
const POLL_BUSY_MS = 4_000;
const POLL_IDLE_MS = 20_000;

type Heading = { tone: FirewallHeadingTone; label: string; text: string; pill: string };

/** What a demo without numbers shows: zeros, not a page that loads for ever. */
const NO_NUMBERS = emptyOverview();

const TAB_LABEL: Record<(typeof BRAIN_TABS)[number], string> = { overview: "Overview", agents: "Agents", settings: "Settings" };

/** The hero's colour: purple while the brain is up, as the design has it. */
const HERO_TONE: Record<FirewallHeadingTone, HeroTone> = { allow: "brand", ask: "ask", block: "block", muted: "neutral" };

/** "1.3 of 40 GB used", from the newest count. */
function diskLine(stats: BrainOverviewView | null): string {
  const used = stats?.latest?.diskUsedBytes;
  const free = stats?.latest?.diskFreeBytes;
  if (used == null || free == null) return "Measured with the first count";
  return `${formatBytes(used)} of ${formatBytes(used + free)} used`;
}

/** What the brain is doing, in one heading. Order matters: a locked disk explains everything else. */
export function brainHeading(b: NonNullable<BrainView["brain"]>): Heading {
  const box = b.box;
  if (!box || box.status === "creating" || box.status === "initializing") {
    const task = box?.setup?.task;
    return {
      tone: "ask",
      label: "Setting up your brain",
      text: task ? `Installing: ${task}. This takes about five minutes.` : "Creating the machine. This takes about five minutes.",
      pill: "Setting up",
    };
  }
  if (box.status === "error") {
    return { tone: "block", label: "Setup failed", text: box.errorMessage || "The brain didn’t finish setting up. Delete it and create it again.", pill: "Failed" };
  }
  if (box.status === "deleting") return { tone: "muted", label: "Deleting the brain", text: "The machine and everything on it are being deleted.", pill: "Deleting" };
  if (box.status === "resizing") {
    return { tone: "ask", label: "Changing size", text: "The machine is changing to its new size. The brain is back in a few minutes.", pill: "Resizing" };
  }
  if (box.disk === "locked") {
    return {
      tone: "block",
      label: "Disk locked",
      text: "Its encrypted disk unlocks automatically once your firewall is up. If it stays locked, unlock it below with the recovery key you had when this brain was created.",
      pill: "Locked",
    };
  }
  if (box.status === "off") return { tone: "ask", label: "Machine powered off", text: "Nothing can search the brain or save to it until the machine is back on.", pill: "Off" };
  if (!box.service) {
    return { tone: "ask", label: "Brain not responding", text: "The machine is running but didn’t answer. If this lasts, try Restart.", pill: "Not responding" };
  }
  if (!box.service.active) return { tone: "ask", label: "Brain stopped", text: "The brain is stopped. Nothing can search it or save to it.", pill: "Stopped" };
  return {
    tone: "allow",
    label: "Your brain is running",
    text: b.agents.some((a) => a.connection) ? "Your connected agents search it and save to it." : "It is ready. Connect your agents to it below.",
    pill: "Running",
  };
}

function busy(view: BrainView): boolean {
  const box = view.brain?.box;
  if (!view.brain) return false;
  if (!box) return true;
  return box.status === "creating" || box.status === "initializing" || box.status === "deleting" || box.status === "starting" || box.status === "stopping" || box.status === "resizing";
}

export function BrainPanel({
  initial,
  disk,
  backups = null,
  update = null,
  overview = null,
  demoTrialCharge = null,
  live = true,
}: {
  initial: BrainView;
  /** What the trial dialog shows in the demo; the live page asks Stripe. */
  demoTrialCharge?: TrialCharge | null;
  /** The Overview's numbers for the demo; the live page reads them itself. */
  overview?: BrainOverviewView | null;
  disk: DiskStatusView | null;
  /** The brain's backups (the agents' panel). Null before the machine exists, or when unreadable. */
  backups?: AgentBackupsView | null;
  /** The software card's first view (the demo); the live page asks the box. */
  update?: AgentUpdateView | null;
  live?: boolean;
}) {
  const [view, setView] = useState<BrainView>(initial);
  const { data: session } = useSession();
  const userId = session?.user?.id ?? null;
  const [size, setSize] = useState<BrainSizeId>(initial.sizes.find((s) => s.allowed)?.id ?? "small");
  const [creating, setCreating] = useState(false);
  const [trialOpen, setTrialOpen] = useState(false);
  const [trialCharge, setTrialCharge] = useState<TrialCharge | null>(null);
  const [trialLoadError, setTrialLoadError] = useState<string | null>(null);
  const [trialPayError, setTrialPayError] = useState<BrainTrialPayError | null>(null);
  /** Bumped when the trial dialog opens or closes, so a late preview answer is dropped. */
  const trialAsk = useRef(0);
  const [running, setRunning] = useState<BrainAction | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [typed, setTyped] = useState("");
  const [withoutBackup, setWithoutBackup] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [diskView, setDiskView] = useState<DiskStatusView | null>(disk);
  const [resizing, setResizing] = useState(false);
  const [confirmHardReboot, setConfirmHardReboot] = useState(false);
  const [hardRebooting, setHardRebooting] = useState(false);

  const refresh = useCallback(async () => {
    if (!live) return;
    try {
      setView(await orpc.brain.get());
    } catch {
      // A failed poll keeps the last view; the next one tries again.
    }
  }, [live]);

  useEffect(() => {
    if (!live) return;
    const t = setTimeout(() => void refresh(), busy(view) ? POLL_BUSY_MS : POLL_IDLE_MS);
    return () => clearTimeout(t);
  }, [live, view, refresh]);

  // The disk card's state is read once by the server. A brain created on this page, or one whose
  // disk locks while the page is open, would otherwise never show the card it tells you to use.
  const boxId = view.brain?.box?.id ?? null;
  const boxDisk = view.brain?.box?.disk ?? null;
  useEffect(() => {
    if (!live || !boxId || (diskView && diskView.state === boxDisk)) return;
    let gone = false;
    orpc.disk
      .getDiskStatus({ vmId: boxId })
      .then((d) => !gone && setDiskView(d))
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [live, boxId, boxDisk, diskView]);

  async function create(endTrial = false) {
    if (!live) {
      toast.success("Demo: nothing is created.");
      closeTrial();
      return;
    }
    setCreating(true);
    setTrialPayError(null);
    try {
      const res = await orpc.brain.create({ size, endTrial });
      toast.success(res.endedTrial ? "Your free trial has ended and your plan is active. Setting up your brain; this takes about five minutes." : "Setting up your brain. This takes about five minutes.");
      closeTrial();
      await refresh();
    } catch (error) {
      const message = (error as Error).message || "Couldn’t create the brain. Try again.";
      if (endTrial) {
        // Shown in the dialog, which stays open, with a link to Billing where the card is changed.
        const reason = (error as { data?: { reason?: BrainTrialPayError["reason"] } }).data?.reason ?? null;
        setTrialPayError({ message, reason });
        await refresh();
      } else toast.error(message);
    } finally {
      setCreating(false);
    }
  }

  /** During the trial, Create brain asks first: it ends the trial and charges the card on file. */
  async function startCreate() {
    if (!view.trial) return void create();
    const asked = ++trialAsk.current;
    setTrialOpen(true);
    setTrialCharge(null);
    setTrialLoadError(null);
    setTrialPayError(null);
    if (!live) return void setTrialCharge(demoTrialCharge);
    try {
      const charge = await orpc.brain.trialCharge({ size });
      // Closed, or opened again for another size, while this was on its way: not this dialog's answer.
      if (asked !== trialAsk.current) return;
      if (!charge) {
        // The trial ended in the meantime (another tab, the 14 days): nothing to confirm here any more.
        // Nothing is created without a second press; the page now shows the plain Create brain.
        closeTrial();
        toast.info("Your free trial has ended, so the brain is added to your monthly bill. Press Create brain again to add it.");
        await refresh();
        return;
      }
      setTrialCharge(charge);
    } catch (error) {
      if (asked === trialAsk.current) setTrialLoadError((error as Error).message || "Couldn’t work out the charge. Try again in a minute.");
    }
  }

  function closeTrial() {
    trialAsk.current++;
    setTrialOpen(false);
  }

  async function command(action: BrainAction) {
    setRunning(action);
    try {
      const res = await orpc.brain.command({ action });
      toast.success(action === "stop" ? "Brain stopped." : res.active ? "Brain is running." : "Done.");
      await refresh();
    } catch (error) {
      toast.error((error as Error).message || "That didn’t work. Try again.");
    } finally {
      setRunning(null);
      setConfirmStop(false);
    }
  }

  async function hardReboot() {
    if (!live) {
      toast.success(HARD_REBOOT_TOAST);
      return;
    }
    setHardRebooting(true);
    try {
      await orpc.brain.hardReboot();
      toast.success(HARD_REBOOT_TOAST);
      await refresh();
    } catch (error) {
      toast.error((error as Error).message || "Couldn’t reboot the brain’s server. Try again.");
    } finally {
      setHardRebooting(false);
    }
  }

  async function destroy() {
    if (!view.brain) return;
    setDeleting(true);
    try {
      const r = await orpc.brain.delete({ confirmName: typed, withoutBackup });
      toast.success(r.deleted ? "Brain deleted." : "Taking a final backup. ControlClaw deletes the brain when it’s done.");
      setConfirmDelete(false);
      setTyped("");
      setWithoutBackup(false);
      await refresh();
    } catch (error) {
      toast.error((error as Error).message || "Couldn’t delete the brain. Try again.");
    } finally {
      setDeleting(false);
    }
  }

  const b = view.brain;
  const sizeOf = (id: BrainSizeId) => view.sizes.find((s) => s.id === id);
  const [tab, setTab] = useHashTab("overview", BRAIN_TABS, BRAIN_TAB_ANCHORS);
  const stats = useBrainOverview(overview ?? (live ? null : NO_NUMBERS), live, b?.box?.id ?? null);
  const serviceUp = b?.box?.status === "running" && b.box.disk !== "locked" && b.box.service?.active === true;

  return (
    <div data-testid="brain-panel">
      <PageHelpState state={!view.entitled ? "plan" : !b ? "off" : "on"} />
      <PageHead
        title="Brain"
        sub="One shared memory for your organization. Your agents search it and save to it, so what one learns the others can use."
      />

      {!view.entitled ? (
        <Card data-testid="brain-not-included" data-tour="brain-not-included">
          <EmptyState icon={Brain} title="Not available on your plan">
            The brain is an extra on the Solo and Team plans.{" "}
            <Link href="/settings/billing" className="font-semibold text-brand underline-offset-2 hover:underline">
              See plans
            </Link>
          </EmptyState>
        </Card>
      ) : !b ? (
        <>
          <CreateCard
            view={view}
            size={size}
            onSize={setSize}
            creating={creating}
            onCreate={() => void startCreate()}
          />
          <BrainTrialDialog
            open={trialOpen}
            onOpenChange={(open) => (open ? setTrialOpen(true) : closeTrial())}
            sizeLabel={`${sizeOf(size)?.label ?? size}, ${sizeOf(size)?.ramGb ?? "?"} GB`}
            charge={trialCharge}
            loadError={trialLoadError}
            submitting={creating}
            payError={trialPayError}
            onConfirm={() => void create(true)}
          />
        </>
      ) : (
        <>
          <BrainStatus
            brain={b}
            sizeLabel={`${sizeOf(b.size)?.label ?? b.size}, ${sizeOf(b.size)?.ramGb ?? "?"} GB`}
            stats={stats}
            canManage={view.canManage}
            running={running}
            onCommand={(a) => (a === "stop" ? setConfirmStop(true) : void command(a))}
            onHardReboot={() => setConfirmHardReboot(true)}
            hardRebooting={hardRebooting}
            onOpen={() => {
              if (live) void openInNewTab(() => orpc.brain.open(), "Couldn’t open the brain");
            }}
            onOpenPages={() => {
              if (live) void openInNewTab(() => orpc.brain.openPages(), "Couldn’t open the brain’s pages");
            }}
          />

          <AnchorTabs
            tabs={BRAIN_TABS.map((id) => ({ id, label: TAB_LABEL[id], flag: id === "settings" && diskView?.state === "locked" ? ("err" as const) : undefined }))}
            active={tab}
            onSelect={setTab}
            className="mt-4"
            data-testid="brain-tabs"
          />

          {tab === "overview" ? <BrainOverview view={stats} running={serviceUp} live={live} /> : null}

          {tab === "agents" ? (
            <div className="mt-5">
              <BrainAgentsCard
                agents={b.agents}
                change={b.change}
                canManage={view.canManage}
                brainUp={b.box?.status === "running" && b.box.disk !== "locked"}
                live={live}
                usage={stats?.agents}
                clients={b.clients}
                mcpUrl={b.mcpUrl}
                userId={userId}
                onChanged={() => void refresh()}
              />
            </div>
          ) : null}

          {tab === "settings" ? (
            <>
              <Sec
                title="Machine"
                className="mt-5"
                right={
                  view.canManage && b.box?.status === "running" ? (
                    <Button size="sm" variant="outline" onClick={() => setResizing(true)} data-testid="brain-resize">
                      <Cpu className="h-3.5 w-3.5" /> Change size
                    </Button>
                  ) : null
                }
              >
                <Card className="px-5 py-2" data-testid="brain-details">
                  <KV
                    rows={[
                      ["Name", b.name],
                      ["Size", `${sizeOf(b.size)?.label ?? b.size} · ${sizeOf(b.size)?.ramGb ?? "?"} GB`],
                      ["Created", new Date(b.createdAt).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })],
                      ["Disk", diskLine(stats)],
                      ["Encrypted disk", b.box ? (b.box.disk === "none" ? "Not reported yet" : b.box.disk === "locked" ? "Locked" : "Open") : "—"],
                    ]}
                  />
                </Card>
              </Sec>
              <Sec title="Model" className="mt-6">
                <BrainModelCard
                  model={b.model}
                  models={b.models}
                  pageCount={b.pageCount}
                  canManage={view.canManage}
                  running={b.box?.status === "running" && b.box.disk !== "locked"}
                  live={live}
                  onChanged={() => void refresh()}
                />
              </Sec>
              {b.box && live ? (
                <ResizeDialog
                  vmId={b.box.id}
                  subject="brain"
                  open={resizing}
                  onOpenChange={setResizing}
                  onStarted={() => {
                    setResizing(false);
                    void refresh();
                  }}
                />
              ) : null}

              <div className="mt-6 flex flex-col gap-3">
                {b.box && b.box.status === "running" ? <BrainUpdateCard vmId={b.box.id} canManage={view.canManage} initial={update} live={live} /> : null}

                {backups && b.box ? (
                  <div id="backups" className="scroll-mt-4" data-testid="brain-backups">
                    <Disclosure title="Backups" meta={backups.backups.length ? `${backups.backups.length} kept` : "None yet"} defaultOpen={false}>
                      <BackupsPanel initial={backups} live={live} />
                    </Disclosure>
                  </div>
                ) : null}

                {diskView && b.box ? (
                  <div id="disk" className="scroll-mt-4" data-testid="brain-disk">
                    <Disclosure
                      title="Encrypted disk"
                      meta={diskView.state === "locked" ? "Locked: needs you" : diskView.state === "unlocked" ? "Open" : "Not reported yet"}
                      defaultOpen={diskView.state === "locked"}
                    >
                      <DiskEncryptionPanel key={`${b.box.id}:${diskView.state}`} initial={diskView} vmId={b.box.id} live={live} />
                    </Disclosure>
                  </div>
                ) : null}
              </div>

              {view.canManage ? (
                <Sec title="Danger zone">
                  <DangerCard data-testid="brain-danger">
                    <DangerRow
                      title="Delete brain"
                      action={
                        <Button
                          variant="outline"
                          size="sm"
                          className="border-block-border text-block-fg"
                          disabled={b.box?.status === "deleting"}
                          onClick={() => setConfirmDelete(true)}
                          data-testid="brain-delete"
                        >
                          <Trash2 className="h-3.5 w-3.5" /> Delete
                        </Button>
                      }
                    >
                      This deletes the machine and everything your agents saved in it. When backups are on, a last backup runs
                      first. You can restore that backup onto a new brain.
                    </DangerRow>
                  </DangerCard>
                </Sec>
              ) : null}
            </>
          ) : null}

          <HardRebootDialog
            open={confirmHardReboot}
            onOpenChange={setConfirmHardReboot}
            name="the brain"
            effect="Agents can’t use the brain"
            onConfirm={() => void hardReboot()}
            testId="brain-confirm-hard-reboot"
          />

          <AlertDialog open={confirmStop} onOpenChange={(o) => !o && running === null && setConfirmStop(false)}>
            <AlertDialogContent data-testid="brain-stop-dialog">
              <AlertDialogHeader>
                <AlertDialogTitle>Stop the brain?</AlertDialogTitle>
                <AlertDialogDescription>
                  Nothing can search it or save to it until you start it again. What is in it is kept.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={running !== null}>Cancel</AlertDialogCancel>
                <Button variant="destructive" disabled={running !== null} onClick={() => void command("stop")} data-testid="brain-stop-submit">
                  {running === "stop" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Square className="h-4 w-4" />}
                  Stop brain
                </Button>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          <AlertDialog open={confirmDelete} onOpenChange={(o) => !o && !deleting && setConfirmDelete(false)}>
            <AlertDialogContent data-testid="brain-delete-dialog">
              <AlertDialogHeader>
                <AlertDialogTitle>Delete {b.name}?</AlertDialogTitle>
                <AlertDialogDescription asChild>
                  <div className="space-y-2">
                    <p>
                      This deletes the machine and everything on it: every page, fact and memory your agents saved. A final
                      backup runs first, then ControlClaw deletes the brain. This takes a few minutes. Your agents are
                      disconnected from it; nothing else changes for them or your firewall.
                    </p>
                    <p>
                      You can restore a new brain from that backup later, in its Backups section.
                    </p>
                    <p>
                      Type <span className="font-mono font-semibold text-ink">{b.name}</span> to confirm.
                    </p>
                  </div>
                </AlertDialogDescription>
              </AlertDialogHeader>
              <Input
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                placeholder={b.name}
                autoComplete="off"
                disabled={deleting}
                data-testid="brain-delete-input"
              />
              <label className="flex items-start gap-2 text-[13px] text-ink-2">
                <Checkbox
                  className="mt-0.5"
                  checked={withoutBackup}
                  onCheckedChange={(v) => setWithoutBackup(v === true)}
                  disabled={deleting}
                  data-testid="brain-delete-without-backup"
                />
                <span>
                  Delete it without a final backup. Use this when backups are off or the brain isn’t running: nothing in it
                  can be recovered.
                </span>
              </label>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
                {/* Not AlertDialogAction: that closes the dialog on click, which would hide the spinner. */}
                <Button
                  variant="destructive"
                  className="disabled:opacity-50"
                  disabled={typed.trim() !== b.name || deleting}
                  onClick={() => void destroy()}
                  data-testid="brain-delete-submit"
                >
                  {deleting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                  Delete brain
                </Button>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      )}
    </div>
  );
}

function CreateCard({
  view,
  size,
  onSize,
  creating,
  onCreate,
}: {
  view: BrainView;
  size: BrainSizeId;
  onSize: (s: BrainSizeId) => void;
  creating: boolean;
  onCreate: () => void;
}) {
  const blocked = !view.hasFirewall
    ? "Create an agent first. The brain runs next to your firewall, and your organization has none yet."
    : !view.canManage
      ? "Only owners and admins can create the brain."
      : null;
  return (
    <Card className="p-5" data-testid="brain-create" data-tour="brain-create">
      <div className="text-[15px] font-semibold text-ink">Create your organization’s brain</div>
      <p className="mt-1 max-w-[62ch] text-pretty text-[13.5px] text-ink-2">
        A machine of its own, next to your firewall, with an encrypted disk. Nothing leaves it except through your
        firewall. Pick a size; you can change your mind later by deleting it and creating another.
      </p>

      <div role="radiogroup" aria-label="Brain size" className="mt-4 grid gap-2 sm:grid-cols-3" data-testid="brain-sizes">
        {view.sizes.map((s) => {
          const selected = s.id === size;
          return (
            <button
              key={s.id}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={!s.allowed || creating}
              onClick={() => onSize(s.id)}
              data-testid={`brain-size-${s.id}`}
              className={cn(
                "rounded-[12px] border px-3.5 py-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                selected ? "border-brand bg-brand-soft" : "border-line bg-surface hover:bg-bg-2",
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[14px] font-semibold text-ink">{s.label}</span>
                <span className="text-[12.5px] text-ink-2">{s.ramGb} GB</span>
              </div>
              <div className="mt-1 text-[12.5px] text-pretty text-ink-2">{s.allowed ? s.blurb : "Not on your plan."}</div>
            </button>
          );
        })}
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button onClick={onCreate} disabled={creating || !!blocked} data-testid="brain-create-submit">
          {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Brain className="h-4 w-4" />}
          Create brain
        </Button>
        {blocked ? (
          <span className="text-[13px] text-ink-2" data-testid="brain-create-blocked">
            {blocked}
          </span>
        ) : view.trial ? (
          <span className="min-w-0 flex-1 basis-[18rem] text-pretty text-[13px] text-ink-2" data-testid="brain-create-trial">
            The free trial doesn’t include the brain. Adding it ends your trial now; you see the charge before anything happens.
          </span>
        ) : null}
      </div>
    </Card>
  );
}

function BrainStatus({
  brain,
  sizeLabel,
  stats,
  canManage,
  running,
  onCommand,
  onOpen,
  onOpenPages,
  onHardReboot,
  hardRebooting,
}: {
  brain: NonNullable<BrainView["brain"]>;
  /** "Small, 4 GB". */
  sizeLabel: string;
  /** The Overview's numbers: the page count and the last save. */
  stats: BrainOverviewView | null;
  canManage: boolean;
  running: BrainAction | null;
  onCommand: (a: BrainAction) => void;
  /** Opens the Hard reboot confirm: the brain's server itself, at Hetzner. */
  onHardReboot: () => void;
  hardRebooting: boolean;
  /** GBrain's own admin page, in a new tab. Owners and admins only. */
  onOpen: () => void;
  /** The brain's own pages (Pages, Lately, Ask, Import, Export), in a new tab. Owners and admins only. */
  onOpenPages: () => void;
}) {
  const heading = brainHeading(brain);
  const box = brain.box;
  const up = box?.status === "running" && box.disk !== "locked";
  const stopped = up && box?.service?.active === false;
  const healthy = heading.tone === "allow";
  const connected = brain.agents.filter((a) => a.connection).length;
  const pages = stats?.latest?.pageCount;
  const saved = ago(stats?.lastSavedAt ?? null);
  // Up: the headline is what it holds, and the line under it who uses it. Anything else: what is
  // wrong, in the words the page has always used.
  const label = healthy ? (pages != null ? `Remembering ${pages.toLocaleString("en-US")} ${pages === 1 ? "page" : "pages"}` : heading.label) : heading.label;
  const meta = healthy
    ? [
        `${connected} ${connected === 1 ? "agent" : "agents"} connected`,
        saved ? `last saved ${saved}` : null,
        pages == null ? "counting pages, first count within 15 minutes" : null,
        sizeLabel,
      ]
        .filter(Boolean)
        .join(" · ")
    : null;
  return (
    <StatusHero
      icon={Brain}
      tone={HERO_TONE[heading.tone]}
      label={<span data-testid="brain-status-label">{label}</span>}
      text={healthy ? (connected === 0 ? heading.text : null) : heading.text}
      meta={meta ? <span data-testid="brain-status-meta">{meta}</span> : null}
      data-testid="brain-status"
      badges={
        <Pill tone={heading.tone}>
          <span data-testid="brain-pill">{heading.pill}</span>
        </Pill>
      }
      actions={
        up && canManage ? (
          <>
            {!stopped && box?.pages ? (
              <Button size="sm" onClick={onOpenPages} data-testid="brain-action-pages">
                <BookOpen className="h-3.5 w-3.5" /> Pages
              </Button>
            ) : null}
            {stopped ? (
              <Button size="sm" disabled={running !== null} onClick={() => onCommand("start")} data-testid="brain-action-start">
                {running === "start" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />} Start
              </Button>
            ) : null}
            <RestartMenu
              onRestart={() => onCommand("restart")}
              restartDisabled={running !== null || hardRebooting}
              spinning={running === "restart" || hardRebooting}
              onHardReboot={onHardReboot}
              hardRebootDisabled={running !== null || hardRebooting}
              testId="brain-action-restart"
            />
            {!stopped ? (
              <span className="inline-flex" data-tour="brain-more">
                <ActionMenu
                  data-testid="brain-more"
                  items={[
                    {
                      label: "GBrain admin",
                      sub: "GBrain’s own admin page, in a new tab",
                      icon: ExternalLink,
                      onClick: onOpen,
                      "data-testid": "brain-action-open",
                    },
                    {
                      label: "Stop brain",
                      sub: "Agents can’t use it until you start it",
                      icon: Square,
                      danger: true,
                      disabled: running !== null,
                      onClick: () => onCommand("stop"),
                      "data-testid": "brain-action-stop",
                    },
                  ]}
                />
              </span>
            ) : null}
          </>
        ) : null
      }
    />
  );
}
