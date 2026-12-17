"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Archive, Calendar, Download, History, KeyRound, Loader2, RefreshCw, RotateCcw, ShieldCheck } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { formatBytes, type BackupChangeView, type BackupSettingsView, type BackupView } from "../lib/backups.schema";
import { FirewallRestoreDialog, RecoveryKeyDialog } from "./BackupDialogs";
import { RecoverCliCard } from "./RecoverCliCard";
import { DiskSealsCard } from "./DiskSealsCard";
import { IDLE, useBackupChange } from "./useBackupChange";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import {
  ActionMenu,
  Card,
  Disclosure,
  Hint,
  IconBox,
  RecapRow,
  Sec,
  ServiceRow,
  StatusLine,
} from "@/app/(dashboard)/components/console-ui";

const POLL_ACTIVE_MS = 3_000;
const POLL_IDLE_MS = 30_000;

/** A provisional row for a firewall restore just started, until the poll brings the real one. */
const BLANK_FIREWALL_CHANGE: BackupChangeView = {
  id: "",
  kind: "firewall_restore",
  vmId: null,
  backupId: null,
  archiveKind: null,
  summary: "",
  status: "queued",
  tofu: false,
  sentVia: null,
  attemptsLeft: null,
  expiresAt: null,
  error: null,
  createdAt: new Date().toISOString(),
  stuck: false,
};

/**
 * `/settings/backups`: turn backups on, see and replace the recovery key, set the schedule, and look
 * at the firewall's own backups. The recovery key is made in `RecoveryKeyDialog`, in the browser;
 * this panel only ever sends its public half.
 */
export function OrgBackupsPanel({ initial, live = true }: { initial: BackupSettingsView; live?: boolean }) {
  const [view, setView] = useState<BackupSettingsView>(initial);
  const [dialog, setDialog] = useState<"new" | "replace" | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The firewall backup the "Put the firewall back" dialog is open for. */
  const [restoring, setRestoring] = useState<BackupView | null>(null);
  const lastPendingId = useRef<string | null>(initial.pending?.id ?? null);

  const refresh = useCallback(async () => {
    if (!live) return view;
    try {
      const fresh = await orpc.backups.settings();
      setView(fresh);
      return fresh;
    } catch (e) {
      console.error("backups.settings failed", e);
      return view;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live]);

  const change = useBackupChange({ kind: "recovery_key", live, initial: initial.pending, onSettled: () => refresh() });
  const { tracking, state, setState } = change;
  // Its own tracker: a firewall restore and a recovery-key change are two different code round
  // trips, and one dialog's state must not follow the other's.
  const fwChange = useBackupChange({
    kind: "firewall_restore",
    vmId: null,
    live,
    initial: initial.firewallRestore.pending,
    onSettled: () => refresh(),
  });

  useEffect(() => {
    if (!live) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const loop = async () => {
      if (stopped) return;
      const fresh = await refresh();
      if (stopped) return;
      timer = setTimeout(loop, fresh.pending || fresh.firewallRestore.pending ? POLL_ACTIVE_MS : POLL_IDLE_MS);
    };
    timer = setTimeout(loop, POLL_ACTIVE_MS);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [live, refresh]);

  useEffect(() => {
    if (view.pending && view.pending.id !== lastPendingId.current) {
      lastPendingId.current = view.pending.id;
      change.setTracking(view.pending);
    }
    if (!view.pending) lastPendingId.current = null;
  }, [view.pending]); // eslint-disable-line react-hooks/exhaustive-deps

  // The same for a firewall restore begun in another tab, or one whose `start` response was lost.
  // Without it the code dialog would never open for it and the button would stay disabled on a
  // change that can only answer CONFLICT.
  const lastFwPendingId = useRef<string | null>(initial.firewallRestore.pending?.id ?? null);
  useEffect(() => {
    const pending = view.firewallRestore.pending;
    if (pending && pending.id !== lastFwPendingId.current) {
      lastFwPendingId.current = pending.id;
      fwChange.setTracking(pending);
    }
    if (!pending) lastFwPendingId.current = null;
  }, [view.firewallRestore.pending]); // eslint-disable-line react-hooks/exhaustive-deps

  // The key dialog closes once the firewall has the key in hand: when it asks for a code, or when
  // it took the key on first use (nobody approved on a channel yet) and the change went straight
  // to applied. That second path never shows a code, so it is spotted from the refreshed view: the
  // recovery key on the page is no longer the one there was when the dialog opened.
  const keyAtOpen = useRef<string | null>(null);
  useEffect(() => {
    if (dialog) keyAtOpen.current = view.recovery?.fingerprint ?? null;
  }, [dialog]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (tracking?.status === "awaiting_code") setDialog(null);
  }, [tracking?.status]);
  useEffect(() => {
    if (dialog && view.recovery && view.recovery.fingerprint !== keyAtOpen.current) setDialog(null);
  }, [dialog, view.recovery]);

  const submitKey = async (keys: { recoveryPublicKey: string; recoverySigningPublicKey: string }) => {
    await change.start(() => orpc.backups.enable(keys), "Asking your firewall to accept the key…");
    await refresh();
  };

  const run = async (name: string, fn: () => Promise<unknown>) => {
    setBusyAction(name);
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError((e as Error).message || "That didn’t work. Try again.");
    } finally {
      setBusyAction(null);
    }
  };

  const blocked = !view.available
    ? "Backups aren’t set up on this deployment yet."
    : !view.hasFirewall
      ? view.recovery
        ? "Your recovery key is saved. Your firewall is created with your first agent and takes the key then; backups start after that."
        : "Your organization has no firewall yet, so there is nowhere to keep the backup keys. Create a secured agent first: it comes with one."
      : !view.firewallReachable
        ? "Your firewall hasn’t reported in recently. Backup settings go through it, so they wait until it is back."
        : null;
  const canAct = view.canManage && !blocked && !tracking;
  const lastFirewallBackup = view.firewallBackups[0]?.startedAt ?? null;
  const codeChange = tracking?.status === "awaiting_code" ? tracking : null;

  return (
    <div data-testid="org-backups-panel">
      {blocked ? (
        <StatusLine tone="warn" className="mb-4" data-testid="org-backups-blocked">
          {blocked}{" "}
          <Link href="/dashboard/firewall" className="font-medium underline">
            Firewall
          </Link>
        </StatusLine>
      ) : null}

      {error ? (
        <StatusLine tone="err" className="mb-4">
          {error}
        </StatusLine>
      ) : null}

      {/* Where this organization stands, before any of the controls. */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3" data-testid="org-backups-glance">
        <GlanceItem icon={KeyRound} label="Recovery key" value={view.recovery ? "Saved" : "Not set up"} warn={!view.recovery} />
        <GlanceItem
          icon={Calendar}
          label="Daily backups"
          value={view.schedule.enabled ? `On · ${String(view.schedule.hourUtc).padStart(2, "0")}:00 UTC` : "Off"}
          warn={!view.schedule.enabled}
        />
        <GlanceItem
          icon={History}
          label="Last firewall backup"
          value={lastFirewallBackup ? <RelativeTime date={lastFirewallBackup} /> : "None yet"}
          warn={!lastFirewallBackup}
        />
      </div>

      <Sec
        icon={KeyRound}
        title="Recovery key"
        sub={
          <>
            Opens your backups after your firewall is rebuilt. Made in your browser.{" "}
            <strong className="font-semibold text-ink">We never see it and cannot recover it for you.</strong>
          </>
        }
        data-testid="org-backups-recovery"
        right={
          view.enabled && view.recovery ? (
            <Button size="sm" variant="outline" disabled={!canAct} onClick={() => { setState(IDLE); setDialog("replace"); }} data-testid="org-backups-replace-key">
              <RefreshCw className="h-3.5 w-3.5" />
              Replace it
            </Button>
          ) : (
            <Button size="sm" variant="brand" disabled={!canAct} onClick={() => { setState(IDLE); setDialog("new"); }} data-testid="org-backups-enable">
              <ShieldCheck className="h-3.5 w-3.5" />
              Turn backups on
            </Button>
          )
        }
      >
        {view.recovery ? (
          <Card data-testid="org-backups-recovery-set">
            <RecapRow
              icon={KeyRound}
              title={
                <>
                  Your recovery key <span className="ml-1.5 font-mono text-[12.5px] font-normal text-ink-2">{view.recovery.fingerprint}</span>
                </>
              }
              desc={
                <>
                  Unlocks your backups · saved <RelativeTime date={view.recovery.setAt} />
                </>
              }
            />
            {view.firewall ? (
              <RecapRow
                icon={ShieldCheck}
                title={
                  <>
                    Your firewall’s key{" "}
                    <span className="ml-1.5 font-mono text-[12.5px] font-normal text-ink-2" data-testid="org-backups-firewall-fingerprint">
                      {view.firewall.fingerprint}
                    </span>
                  </>
                }
                desc="Approves recovery on a rebuilt firewall"
              />
            ) : null}
          </Card>
        ) : null}

        {view.recovery && view.diskSeals ? (
          <DiskSealsCard
            seals={view.diskSeals}
            canAct={canAct}
            busy={state.busy}
            onConfirm={() => {
              setState(IDLE);
              void change.start(() => orpc.backups.confirmKey(), "Asking your firewall to send a code…").then(() => refresh());
            }}
          />
        ) : null}

        {view.recovery?.awaitingFirewall && view.hasFirewall ? (
          <StatusLine data-testid="org-backups-recovery-awaiting">Your firewall hasn’t taken this key yet. It will on its next check-in.</StatusLine>
        ) : view.recovery?.tofu && !view.diskSeals?.notMoved ? (
          <StatusLine tone="warn">Accepted without a code: nobody is approved on a channel yet.</StatusLine>
        ) : null}
      </Sec>

      {view.enabled ? (
        <Sec
          icon={Calendar}
          title="Daily backups"
          data-testid="org-backups-schedule"
          sub={
            <>
              Every agent and the firewall, daily at {String(view.schedule.hourUtc).padStart(2, "0")}:00 UTC and before every
              update. Kept: 7 days and 4 weeks.
              {view.lastRunAt ? (
                <>
                  {" "}
                  Last one <RelativeTime date={view.lastRunAt} />.
                </>
              ) : null}
            </>
          }
          right={
            <div className="flex items-center gap-2">
              <Label htmlFor="schedule-switch" className="text-[13px] text-ink-2">
                {view.schedule.enabled ? "On" : "Off"}
              </Label>
              <Switch
                id="schedule-switch"
                checked={view.schedule.enabled}
                disabled={!view.canManage || busyAction === "schedule"}
                onCheckedChange={(checked) => void run("schedule", () => orpc.backups.setSchedule({ scheduleEnabled: checked }))}
                data-testid="org-backups-schedule-switch"
              />
            </div>
          }
        />
      ) : null}

      {/* Not gated on `enabled` alone, unlike the sections above. A REBUILT firewall holds no
          recovery key, so the console reads backups as off — and that is exactly the firewall this
          section exists for: its predecessor's backups are still here and still the way back. */}
      {view.enabled || view.firewallRestore.restorableBackupIds.length > 0 ? (
        <Sec
          icon={Archive}
          title="Your firewall’s own backup"
          sub="Channel tokens, model keys, certificate authority, rules. Opens with your recovery key only."
          data-testid="org-backups-firewall"
          right={
            <Button
              size="sm"
              variant="brand"
              disabled={!canAct || !view.recovery || busyAction === "firewall"}
              onClick={() => void run("firewall", () => orpc.backups.firewallNow())}
              data-testid="org-backups-firewall-now"
            >
              {busyAction === "firewall" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Archive className="h-3.5 w-3.5" />}
              Back it up now
            </Button>
          }
        >
          {view.firewallBackups.length === 0 ? (
            <StatusLine>Nothing yet.</StatusLine>
          ) : (
            <Card data-testid="org-backups-firewall-list">
              {view.firewallBackups.map((b) => (
                <FirewallBackupRow
                  key={b.id}
                  backup={b}
                  canManage={view.canManage}
                  restorable={view.firewallRestore.restorableBackupIds.includes(b.id)}
                  canRestore={view.firewallRestore.can && !fwChange.tracking}
                  restoreReason={view.firewallRestore.reason}
                  onRestore={() => { fwChange.setState(IDLE); setRestoring(b); }}
                  onDownload={() => void run("download", async () => {
                    const { url } = await orpc.backups.download({ backupId: b.id, archiveKind: "firewall" });
                    window.location.href = url;
                  })}
                  onKeyMaterial={() => void run("key-material", async () => {
                    const { url } = await orpc.backups.download({ backupId: b.id, archiveKind: "firewall" });
                    window.location.href = `${url}?key-material=1`;
                  })}
                />
              ))}
            </Card>
          )}

          <Hint data-testid="org-backups-firewall-restore-note">
            <strong className="font-semibold text-ink">Put the firewall back</strong> restores a rebuilt firewall from a
            backup. It needs the recovery key.
            {/* Only when there is something to say. A firewall that simply took every backup in
                this list is not refusing anything — there is nothing to put back. */}
            {view.firewallRestore.reason ? (
              <>
                {" "}
                <span className="text-ink" data-testid="org-backups-firewall-restore-reason">
                  {view.firewallRestore.reason}
                </span>
              </>
            ) : null}
          </Hint>
        </Sec>
      ) : null}

      {/*
        The way back that does not go through us. It was on the page rather than only in the
        dialog so an owner whose firewall was rebuilt would see it before the button that goes
        through ControlClaw; it is now behind a disclosure, closed, because it is four steps of
        command line on a page that is mostly two switches. The dialog still leads with it.
      */}
      {view.firewallRestore.restorableBackupIds.length > 0 ? (
        <div className="mt-9">
          <Disclosure title="Advanced" meta="Restore from your own computer" data-testid="org-backups-advanced">
            <RecoverCliCard
              cli={view.recoverCli}
              backup={view.firewallBackups.find((b) => view.firewallRestore.restorableBackupIds.includes(b.id)) ?? null}
              mode="firewall"
            />
          </Disclosure>
        </div>
      ) : null}

      <RecoveryKeyDialog
        open={dialog !== null}
        replace={dialog === "replace"}
        disks={dialog === "replace" ? view.diskSeals : null}
        state={state}
        onClose={() => setDialog(null)}
        onSubmit={(keys) => void submitKey(keys)}
      />
      <FirewallRestoreDialog
        open={restoring !== null}
        backup={restoring}
        firewall={view.firewall}
        eligibility={view.firewallRestore}
        cli={view.recoverCli}
        state={fwChange.state}
        onClose={() => setRestoring(null)}
        onSubmit={async ({ rewrapped, typed, recoverySigningPublicKey }) => {
          const backupId = restoring!.id;
          // The RPC is called here rather than through `fwChange.start`, which swallows a failure
          // into its own state and would leave this dialog closing over an error nobody sees. The
          // dialog stays open on a refusal — which is where the sentence explaining it belongs.
          let changeId: string;
          try {
            fwChange.setState({ busy: true, error: null, note: "Asking your firewall to put itself back…" });
            ({ changeId } = await orpc.backups.restoreFirewall({ backupId, rewrapped, typed, recoverySigningPublicKey }));
          } catch (error) {
            fwChange.setState({ busy: false, error: (error as Error).message || "That didn’t work. Try again.", note: null });
            return;
          }
          fwChange.setState(IDLE);
          fwChange.setTracking({ ...(view.firewallRestore.pending ?? BLANK_FIREWALL_CHANGE), id: changeId });
          setRestoring(null);
          await refresh();
        }}
      />
      <ConfirmCodeDialog
        change={fwChange.tracking?.status === "awaiting_code" ? fwChange.tracking : null}
        state={fwChange.state}
        sender="Your agent"
        warning="This replaces every key your firewall holds. Only confirm if you asked for it."
        onSubmit={fwChange.confirm}
        onCancel={() => void fwChange.cancel()}
      />
      <ConfirmCodeDialog
        change={codeChange}
        state={state}
        sender="Your agent"
        warning="Anyone with this recovery key can open every backup taken from now on. Once a box’s disk is sealed to the key, they can open that disk too. Only confirm if the fingerprint in the message matches the one you just saved."
        onSubmit={change.confirm}
        onCancel={() => void change.cancel()}
      />
    </div>
  );
}

/**
 * One firewall backup: when it was taken, how big it is, and what can be done with it.
 *
 * Download is the common one and stays a button; the rarer two — the key material for a copy
 * downloaded before archives carried their own, and putting a rebuilt firewall back — are in the
 * menu, so the row still fits on a phone.
 */
function FirewallBackupRow({
  backup,
  canManage,
  restorable,
  canRestore,
  restoreReason,
  onRestore,
  onDownload,
  onKeyMaterial,
}: {
  backup: BackupView;
  canManage: boolean;
  /** Only a backup some OTHER firewall took: putting this one's own state back changes nothing. */
  restorable: boolean;
  canRestore: boolean;
  restoreReason: string | null;
  onRestore: () => void;
  onDownload: () => void;
  onKeyMaterial: () => void;
}) {
  const done = backup.status === "complete";
  return (
    <ServiceRow
      data-testid={`org-backups-firewall-${backup.id}`}
      off={!done}
      name={<RelativeTime date={backup.startedAt} />}
      desc={
        done
          ? `${formatBytes(backup.cipherBytes)} stored`
          : backup.status === "failed"
            ? (backup.error ?? "Didn’t finish")
            : "In progress"
      }
      right={
        done && canManage ? (
          <>
            <Button size="sm" variant="outline" onClick={onDownload} data-testid="org-backups-firewall-download">
              <Download className="h-3.5 w-3.5" />
              Download
            </Button>
            <ActionMenu
              data-testid={`org-backups-firewall-menu-${backup.id}`}
              items={[
                ...(restorable
                  ? [
                      {
                        label: "Put the firewall back…",
                        sub: restoreReason ?? "Restore a rebuilt firewall",
                        icon: RotateCcw,
                        disabled: !canRestore,
                        onClick: onRestore,
                        "data-testid": "org-backups-firewall-restore",
                      },
                    ]
                  : []),
                {
                  label: "Key material",
                  sub: "For a copy you downloaded earlier",
                  icon: KeyRound,
                  onClick: onKeyMaterial,
                  "data-testid": "org-backups-firewall-key-material",
                },
              ]}
            />
          </>
        ) : null
      }
    />
  );
}

/** One fact in the strip at the top of the page: an icon, what it is, and where it stands. */
function GlanceItem({
  icon: Icon,
  label,
  value,
  warn,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: React.ReactNode;
  warn?: boolean;
}) {
  return (
    <div className="flex items-center gap-3 rounded-xl border border-line bg-surface px-4 py-3.5">
      <IconBox icon={Icon} size={34} tone={warn ? "ask" : "allow"} className="rounded-[10px]" />
      <div className="min-w-0">
        <div className="text-[12px] text-ink-2">{label}</div>
        <div className="truncate text-[14px] font-semibold text-ink">{value}</div>
      </div>
    </div>
  );
}
