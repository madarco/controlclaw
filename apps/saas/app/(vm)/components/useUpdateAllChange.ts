"use client";

import { orpc } from "@/lib/orpc.client";
import { useFirewallChange } from "@/app/(channels)/components/useFirewallChange";
import type { UpdateBatchView } from "../lib/update-all.schema";

/**
 * Follows one whole-organization update from proposal to outcome (T-100).
 *
 * The mechanics — the poll loop, the wrong-code handling, the stuck note — are shared with
 * channels, model providers and both kinds of single-box update; this only binds the batch RPC and
 * the shape of a provisional row.
 *
 * One difference from its three siblings, and it is why the hook is worth reading: for them
 * `applied` is the end, and `useFirewallChange` drops the change and tells the caller it is done.
 * Here `applied` on the firewall's side becomes `running` on ours, which is not a terminal status,
 * so the loop keeps polling and the modal keeps drawing per-row progress for as long as the boxes
 * take. The row only settles when the workflow says `done` or `failed`.
 */
export function useUpdateAllChange(opts: { live: boolean; initial: UpdateBatchView | null; onSettled: () => void | Promise<unknown> }) {
  return useFirewallChange<UpdateBatchView>({
    live: opts.live,
    initial: opts.initial,
    onSettled: opts.onSettled,
    // `running` is not a status the shared hook knows, so it falls through every branch and keeps
    // polling — which is what the modal needs. These are the ends it cannot infer.
    //
    // `failed` is in here although the shared hook has a branch for it: that branch clears the
    // tracked change and puts the error in `state.error`, which for the other features belongs next
    // to the field that has to change. A batch has no such field — the rows themselves say which
    // box failed — so it keeps the change and lets the modal draw them.
    isFinished: (c) => c.status === "done" || c.status === "failed",
    rpc: {
      // `useFirewallChange` speaks in `changeId`; a batch's id is its `batchId`. Adapted here rather
      // than renamed in the schema, so the RPC reads the way the rest of this feature does.
      getChange: ({ changeId }) => orpc.updateAll.getChange({ batchId: changeId }),
      confirm: ({ changeId, code }) => orpc.updateAll.confirm({ batchId: changeId, code }),
      cancel: ({ changeId }) => orpc.updateAll.cancel({ batchId: changeId }),
    },
    blank: (changeId) => ({
      id: changeId,
      summary: "",
      status: "queued",
      tofu: false,
      sentVia: null,
      attemptsLeft: null,
      expiresAt: null,
      error: null,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      stuck: false,
      items: [],
    }),
  });
}
