"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Archive, CheckCircle2, Clock, Download, History, KeyRound, Loader2, RotateCcw, ShieldAlert, XCircle } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { archiveKindsFor, formatBytes, type AgentBackupsView, type BackupView, type BoxArchiveKind } from "../lib/backups.schema";
import { RestoreDialog } from "./BackupDialogs";
import { IDLE, useBackupChange } from "./useBackupChange";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";

const POLL_ACTIVE_MS = 3_000;
const POLL_IDLE_MS = 30_000;

/**
 * An agent's Backups tab: the list, Back up now, Restore and Download. Everything a person does here
 * ends up as a firewall command, because the firewall is what holds the keys.
 */
export function BackupsPanel({ initial, live = true }: { initial: AgentBackupsView; live?: boolean }) {
  const [view, setView] = useState<AgentBackupsView>(initial);
  const [restoring, setRestoring] = useState<{ backup: BackupView; archiveKind: BoxArchiveKind } | null>(null);
  // The organization's brain is backed up the same way, as one archive (docs/plans/gbrain.md §10).
  const brain = view.vm.role === "gbrain";
  const [starting, setStarting] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const lastPendingId = useRef<string | null>(initial.pending?.id ?? null);

  const refresh = useCallback(async () => {
    if (!live) return view;
    try {
      const fresh = await orpc.backups.forAgent({ vmId: initial.vm.id });
      setView(fresh);
      return fresh;
    } catch (error) {
      console.error("backups.forAgent failed", error);
      return view;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, initial.vm.id]);

  const change = useBackupChange({ kind: "restore", vmId: initial.vm.id, live, initial: initial.pending, onSettled: () => refresh() });
  const { tracking, state, setState } = change;

  useEffect(() => {
    if (!live) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const loop = async () => {
      if (stopped) return;
      const fresh = await refresh();
      if (stopped) return;
      timer = setTimeout(loop, fresh.pending || fresh.running ? POLL_ACTIVE_MS : POLL_IDLE_MS);
    };
    timer = setTimeout(loop, POLL_ACTIVE_MS);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [live, refresh]);

  // Pick up a change proposed in another tab, or one already in flight when the page loaded.
  useEffect(() => {
    if (view.pending && view.pending.id !== lastPendingId.current) {
      lastPendingId.current = view.pending.id;
      change.setTracking(view.pending);
    }
    if (!view.pending) lastPendingId.current = null;
  }, [view.pending]); // eslint-disable-line react-hooks/exhaustive-deps

  // The code dialog takes over from the restore dialog.
  useEffect(() => {
    if (tracking?.status === "awaiting_code") setRestoring(null);
  }, [tracking?.status]);

  const backUpNow = async () => {
    setStarting(true);
    setListError(null);
    try {
      await orpc.backups.now({ vmId: view.vm.id, kinds: archiveKindsFor(view.vm.role) });
      await refresh();
    } catch (error) {
      setListError((error as Error).message || "Couldn’t start the backup. Try again.");
    } finally {
      setStarting(false);
    }
  };

  /**
   * `keyMaterial` hands out the prelude on its own — the header, the manifest hash and the sealed
   * data keys — for an archive downloaded before archives carried it. `recover --header-file` takes
   * that file. A fresh download needs none of this: it is self-contained.
   */
  const download = async (backup: BackupView, archiveKind: string, keyMaterial = false) => {
    setListError(null);
    try {
      const { url } = await orpc.backups.download({ backupId: backup.id, archiveKind: archiveKind as BoxArchiveKind });
      window.location.href = keyMaterial ? `${url}?key-material=1` : url;
    } catch (error) {
      setListError((error as Error).message || "Couldn’t download that archive. Try again.");
    }
  };

  const restore = async (input: { rewrapped?: string; recoverySigningPublicKey?: string }) => {
    if (!restoring) return;
    const target = restoring;
    await change.start(
      () => orpc.backups.restore({ backupId: target.backup.id, archiveKind: target.archiveKind, vmId: view.vm.id, ...input }),
      "Asking your firewall to restore this backup…",
    );
    setRestoring(null);
    await refresh();
  };

  const blocked = blockingReason(view);
  const canAct = view.canManage && !blocked && !tracking && !view.running;
  const name = view.vm.displayName || view.vm.name;
  const codeChange = tracking?.status === "awaiting_code" ? tracking : null;

  return (
    <div className="grid gap-4" data-testid="backups-panel">
      {blocked ? (
        <div className="flex gap-3 rounded-xl border border-ask-border bg-ask-soft px-4 py-3 text-[13.5px] text-ask-fg" data-testid="backups-blocked">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <div>{blocked}</div>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" disabled={!canAct || starting} onClick={() => void backUpNow()} data-testid="backups-run-now">
          {starting || view.running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Archive className="h-3.5 w-3.5" />}
          {view.running ? "Backing up…" : "Back up now"}
        </Button>
        <span className="text-[13px] text-ink-2">
          {view.backups.length === 0
            ? "Nothing yet."
            : `${view.backups.length} backup${view.backups.length === 1 ? "" : "s"}: the last 7 days and 4 weeks.`}
        </span>
        <Button asChild size="sm" variant="outline" className="ml-auto">
          <Link href="/settings/backups" data-testid="backups-settings-link">
            Backup settings
          </Link>
        </Button>
      </div>

      {listError ? (
        <div className="rounded-xl border border-block-border bg-block-soft px-4 py-3 text-[13px] text-block" data-testid="backups-error">
          {listError}
        </div>
      ) : null}

      {view.backups.length > 0 ? (
        <div className="overflow-x-auto rounded-[14px] border border-line" data-testid="backups-list">
          <table className="w-full min-w-[640px] border-collapse text-[13px]">
            <thead>
              <tr className="border-b border-line bg-bg-2 text-left text-[12px] uppercase tracking-wide text-ink-2">
                <th className="px-4 py-2.5 font-medium">Taken</th>
                <th className="px-4 py-2.5 font-medium">Size</th>
                <th className="px-4 py-2.5 font-medium">Why</th>
                <th className="px-4 py-2.5 font-medium">State</th>
                <th className="px-4 py-2.5 font-medium" />
              </tr>
            </thead>
            <tbody>
              {view.backups.map((b) => (
                <BackupRow
                  key={b.id}
                  backup={b}
                  canAct={canAct}
                  onRestore={(archiveKind) => {
                    setState(IDLE);
                    setRestoring({ backup: b, archiveKind });
                  }}
                  onDownload={(archiveKind, keyMaterial) => void download(b, archiveKind, keyMaterial)}
                />
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      <RestoreDialog
        open={!!restoring && !codeChange}
        backup={restoring?.backup ?? null}
        archiveKind={restoring?.archiveKind ?? "workspace"}
        agentName={name}
        // The BOX name, which is what `--agent` resolves against on the firewall. `name` above is
        // the display name, which is what the dialog's heading should say and nothing else.
        agentBoxName={view.vm.name}
        firewall={view.firewall}
        cli={view.recoverCli}
        state={state}
        onClose={() => setRestoring(null)}
        onSubmit={(input) => void restore(input)}
      />
      <ConfirmCodeDialog
        change={codeChange}
        state={state}
        sender={brain ? "Your firewall" : "Your agent"}
        warning={
          brain
            ? "Restoring replaces everything in the brain. Anything your agents saved since this backup was taken is lost."
            : "Restoring replaces what is on the agent now. Anything it has changed since this backup was taken is lost."
        }
        onSubmit={change.confirm}
        onCancel={() => void change.cancel()}
      />
    </div>
  );
}

/** Why the buttons are off, in the words that say what to do about it. Null when nothing is wrong. */
function blockingReason(view: AgentBackupsView): string | null {
  if (!view.available) return "Backups aren’t set up on this deployment yet.";
  if (!view.secured) return "Backups need the firewall, and this is an unsecured development box. A secured agent gets one.";
  if (!view.hasFirewall) return "Your organization has no firewall yet, so there is nowhere to keep the backup keys. Create a secured agent first: it comes with one.";
  if (!view.enabled) return "Backups are off for this organization. Turn them on in Backup settings, where you get a recovery key to save.";
  if (!view.firewallReachable) return "Your firewall hasn’t reported in recently. Backups go through it, so they wait until it is back.";
  return null;
}

const TRIGGER_LABEL: Record<string, string> = {
  manual: "You asked",
  scheduled: "Daily",
  pre_update: "Before an update",
  pre_delete: "Before it was deleted",
};

function BackupRow({
  backup,
  canAct,
  onRestore,
  onDownload,
}: {
  backup: BackupView;
  canAct: boolean;
  onRestore: (archiveKind: BoxArchiveKind) => void;
  onDownload: (archiveKind: string, keyMaterial?: boolean) => void;
}) {
  const running = backup.status === "pending" || backup.status === "running";
  return (
    <tr className="border-b border-line/60 last:border-0" data-testid={`backup-row-${backup.id}`}>
      <td className="px-4 py-3 align-top">
        <div className="text-ink"><RelativeTime date={backup.startedAt} /></div>
        {backup.expiresAt ? (
          <div className="flex items-center gap-1 text-[12px] text-ink-2">
            <Clock className="h-3 w-3" />
            Deleted <RelativeTime date={backup.expiresAt} />
          </div>
        ) : null}
      </td>
      <td className="px-4 py-3 align-top text-ink-2">
        {backup.status === "complete" ? (
          <>
            {formatBytes(backup.plainBytes)}
            <div className="text-[12px]">{formatBytes(backup.cipherBytes)} stored</div>
          </>
        ) : (
          "—"
        )}
      </td>
      <td className="px-4 py-3 align-top text-ink-2">{TRIGGER_LABEL[backup.trigger] ?? backup.trigger}</td>
      <td className="px-4 py-3 align-top">
        <StateBadge backup={backup} />
      </td>
      <td className="px-4 py-3 align-top">
        {backup.status === "complete" ? (
          <div className="flex flex-wrap justify-end gap-1.5">
            {backup.archives
              .filter((a) => a.kind === "workspace" || a.kind === "state" || a.kind === "gbrain")
              .map((a) => (
                <div key={a.kind} className="flex items-center gap-1">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canAct}
                    onClick={() => onRestore(a.kind as BoxArchiveKind)}
                    data-testid={`backup-restore-${a.kind}`}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    {a.kind === "workspace" ? "Restore files" : a.kind === "gbrain" ? "Restore" : "Restore settings"}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={!canAct} onClick={() => onDownload(a.kind)} title={`Download the encrypted ${a.kind} archive`} data-testid={`backup-download-${a.kind}`}>
                    <Download className="h-3.5 w-3.5" />
                  </Button>
                  {/* For an archive downloaded before archives carried their own key material.
                      `npx @controlclaw/recover --header-file` takes this file. */}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!canAct}
                    onClick={() => onDownload(a.kind, true)}
                    title="Download this archive’s key material, for a copy you downloaded earlier"
                    data-testid={`backup-key-material-${a.kind}`}
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ))}
          </div>
        ) : running ? (
          <div className="flex items-center justify-end gap-1.5 text-[12.5px] text-ink-2">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            Sealing and uploading
          </div>
        ) : null}
      </td>
    </tr>
  );
}

function StateBadge({ backup }: { backup: BackupView }) {
  if (backup.status === "failed") {
    return (
      <span className="flex items-start gap-1.5 text-block" title={backup.error ?? undefined}>
        <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>
          Didn’t finish
          {backup.error ? <span className="block text-[12px] text-ink-2">{backup.error}</span> : null}
        </span>
      </span>
    );
  }
  if (backup.status === "pending" || backup.status === "running") {
    return <span className="text-ink-2">In progress</span>;
  }
  if (backup.needsRecoveryKey) {
    return (
      <span className="flex items-start gap-1.5 text-ask-fg" data-testid="backup-needs-recovery-key">
        <History className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>
          Needs your recovery key
          <span className="block text-[12px] text-ink-2">Taken before your firewall was rebuilt</span>
        </span>
      </span>
    );
  }
  return (
    <span className={cn("flex items-center gap-1.5 text-ink-2")}>
      <CheckCircle2 className="h-3.5 w-3.5 text-allow" />
      Ready
    </span>
  );
}
