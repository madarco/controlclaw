"use client";

import { orpc } from "@/lib/orpc.client";
import { useFirewallChange } from "@/app/(channels)/components/useFirewallChange";
import type { BackupChangeView } from "../lib/backups.schema";

export { IDLE, type Busy } from "@/app/(channels)/components/useFirewallChange";

/**
 * Follows one backup change — a restore, or setting the recovery key — from proposal to outcome. The
 * mechanics (the poll loop, the wrong-code handling, the stuck note) are shared with channels, model
 * providers and updates; this only binds the backup RPC and the shape of a provisional row.
 */
export function useBackupChange(opts: {
  kind: "restore" | "recovery_key" | "firewall_restore";
  vmId?: string | null;
  live: boolean;
  initial: BackupChangeView | null;
  onSettled: () => void | Promise<unknown>;
}) {
  return useFirewallChange<BackupChangeView>({
    live: opts.live,
    initial: opts.initial,
    onSettled: opts.onSettled,
    rpc: { getChange: orpc.backups.getChange, confirm: orpc.backups.confirm, cancel: orpc.backups.cancel },
    blank: (changeId) => ({
      id: changeId,
      kind: opts.kind,
      vmId: opts.vmId ?? null,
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
    }),
  });
}
