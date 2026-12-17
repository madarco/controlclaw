"use client";

import { orpc } from "@/lib/orpc.client";
import { useFirewallChange } from "@/app/(channels)/components/useFirewallChange";
import type { DriveChangeView } from "../lib/drive.schema";

export { IDLE, type Busy } from "@/app/(channels)/components/useFirewallChange";

/**
 * Follows one Drive change from proposal to outcome. The mechanics — polling, the code step, the
 * cancel — are shared with channels, model providers and app integrations (`useFirewallChange`);
 * this only binds the Drive RPC and the shape of a provisional row.
 */
export function useDriveChange(opts: { live: boolean; initial: DriveChangeView | null; onSettled: () => void | Promise<unknown> }) {
  return useFirewallChange<DriveChangeView>({
    live: opts.live,
    initial: opts.initial,
    onSettled: opts.onSettled,
    rpc: { getChange: orpc.drive.getChange, confirm: orpc.drive.confirmChange, cancel: orpc.drive.cancelChange },
    blank: (changeId) => ({
      id: changeId,
      kind: "add_folder",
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
