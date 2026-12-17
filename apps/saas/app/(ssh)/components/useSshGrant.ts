"use client";

import { orpc } from "@/lib/orpc.client";
import { useFirewallChange } from "@/app/(channels)/components/useFirewallChange";
import type { SshGrantView } from "../lib/ssh.schema";

/**
 * Follows one shell-access grant from proposal to outcome. The poll loop, the wrong-code handling
 * and the stuck note are shared with channels, model providers and updates; this only binds the
 * RPC and the shape of a provisional row.
 *
 * The RPC calls its id `grantId` rather than `changeId` — a grant is not a change, it outlives the
 * round trip that created it — so the three methods are adapted here instead of bending the name
 * in the router. `cancel` maps to `close`, which is the one button: whatever state a grant is in,
 * ending it is the same request.
 */
export function useSshGrant(opts: { vmId: string; live: boolean; initial: SshGrantView | null; onSettled: () => void | Promise<unknown> }) {
  return useFirewallChange<SshGrantView>({
    live: opts.live,
    initial: opts.initial,
    onSettled: opts.onSettled,
    rpc: {
      getChange: ({ changeId }) => orpc.ssh.getChange({ grantId: changeId }),
      confirm: ({ changeId, code }) => orpc.ssh.confirm({ grantId: changeId, code }),
      cancel: ({ changeId }) => orpc.ssh.close({ grantId: changeId }),
    },
    blank: (grantId) => ({
      id: grantId,
      vmId: opts.vmId,
      summary: "",
      status: "queued",
      tofu: false,
      sentVia: null,
      attemptsLeft: null,
      expiresAt: null,
      error: null,
      createdAt: new Date().toISOString(),
      stuck: false,
      note: null,
      windowHours: 24,
      sshUser: null,
      host: null,
      // A placeholder for a grant that has not opened yet, so it says nothing either way. What a
      // session will actually be is the box's answer, and the panel's copy does not read this.
      sudo: false,
      fingerprint: null,
      openedAt: null,
      endsAt: null,
      closedAt: null,
      readCount: 0,
      lastReadAt: null,
      requestedBy: null,
    }),
  });
}
