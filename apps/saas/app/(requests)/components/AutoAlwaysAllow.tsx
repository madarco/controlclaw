"use client";

import { orpc } from "@/lib/orpc.client";
import { RulesCodePanel } from "@/app/(security)/components/RulesCodePanel";
import { useRulesChange, type RulesPending } from "@/app/(security)/components/useRulesChange";
import type { AutoApproveSnapshot } from "@controlclaw/console-ui/lib/auto-approve-schema";

/**
 * "Always allow" where the firewall keeps the Auto approve rules (docs/features/requests.md): the
 * rule for this exact request is proposed to the firewall, which sends its code, since the rule lets
 * more through. Once the firewall applied it, the request is approved. EmailAlwaysAllow works the
 * same way for a new email recipient.
 */
export function useAutoAlwaysAllow({
  requestId,
  onApproved,
  demo,
}: {
  requestId: string;
  onApproved: () => Promise<void> | void;
  /** The demo page: no firewall. */
  demo?: { pending?: RulesPending; error?: string };
}) {
  const change = useRulesChange<null, AutoApproveSnapshot>({
    rpc: {
      change: () => orpc.requests.alwaysAllowRule({ id: requestId }),
      status: (input) => orpc.autoApprove.status(input),
      confirm: (input) => orpc.autoApprove.confirm(input),
      cancel: (input) => orpc.autoApprove.cancel(input),
    },
    demo,
    onSnapshot: () => undefined,
    onSaved: () => void onApproved(),
  });
  return { change, start: () => change.send(null), busy: change.busy || !!change.pending };
}

/** The code panel and any error, under the card's buttons. */
export function AutoAlwaysAllowPanel({ requestId, change }: { requestId: string; change: ReturnType<typeof useAutoAlwaysAllow>["change"] }) {
  return (
    <>
      {change.pending ? (
        <RulesCodePanel
          id={`auto-always-${requestId}`}
          pending={change.pending}
          code={change.code}
          busy={change.busy}
          onCode={change.setCode}
          onConfirm={(cancel) => void change.confirm(cancel)}
          label="An Auto approve rule that always allows this request"
          className="mt-3"
        />
      ) : null}
      {change.error ? (
        <p className="mt-2 text-[12.5px] text-block-fg" role="alert">
          {change.error}
        </p>
      ) : null}
    </>
  );
}
