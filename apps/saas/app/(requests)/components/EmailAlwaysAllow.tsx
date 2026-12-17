"use client";

import { useState } from "react";
import { ShieldCheck } from "lucide-react";
import { listed, type MailboxRef } from "@controlclaw/console-ui/lib/agent/email-rules-schema";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { RulesCodePanel } from "@/app/(security)/components/RulesCodePanel";
import { useRulesChange, type RulesPending } from "@/app/(security)/components/useRulesChange";
import type { EmailChange, EmailRulesSnapshot } from "@/app/(email)/lib/email-rules.schema";
import { EMAIL_MAILBOX_KEY, EMAIL_RECIPIENT_KEY } from "../lib/requests.schema";

/** Who an email recipient request is about, from the rows the firewall gave; null for an older firewall's request. */
export function emailTargetOf(detail: Array<[string, string]>): { recipient: string; mailbox: string } | null {
  const recipient = detail.find(([k]) => k === EMAIL_RECIPIENT_KEY)?.[1];
  const mailbox = detail.find(([k]) => k === EMAIL_MAILBOX_KEY)?.[1];
  return recipient && mailbox ? { recipient, mailbox } : null;
}

/** `agentmail:ana@agentmail.to` → `ana@agentmail.to`; Gmail says so. */
export function mailboxText(ref: string): string {
  const address = ref.replace(/^[a-z]+:/, "");
  return ref.startsWith("gmail:") ? `${address} (Gmail)` : address;
}

/**
 * "Always allow" on a new-recipient request: lists the recipient for that mailbox, which widens the
 * email rules and so waits for the code the firewall sends (docs/plans/email-rules.md §3). Once the
 * firewall applied it, the request is approved, so the waiting agent sends again.
 */
export function useEmailAlwaysAllow({
  target,
  onApproved,
  demo,
}: {
  target: { recipient: string; mailbox: string } | null;
  onApproved: () => Promise<void> | void;
  /** The demo page: no firewall. */
  demo?: { pending?: RulesPending; error?: string };
}) {
  const change = useRulesChange<EmailChange, EmailRulesSnapshot>({
    rpc: orpc.emailRules,
    demo,
    onSnapshot: () => undefined,
    onSaved: () => void onApproved(),
  });
  const [checking, setChecking] = useState(false);
  const start = async () => {
    if (!target) return;
    // Already listed for this mailbox (another card, another admin): adding again would be refused,
    // and there is nothing to confirm. Approving is all that is left.
    if (!demo) {
      setChecking(true);
      try {
        const { rules } = await orpc.emailRules.get();
        if (listed(rules.outbound.recipients, target.recipient, target.mailbox as MailboxRef)) {
          await onApproved();
          return;
        }
      } catch {
        /* The firewall did not answer: the change below says so. */
      } finally {
        setChecking(false);
      }
    }
    await change.send({ action: "add_recipient", entry: { value: target.recipient, mailbox: target.mailbox } });
  };
  return { change, start, busy: checking || change.busy || !!change.pending };
}

export function EmailAlwaysAllowButton({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="outline-surface"
      size="sm"
      className="h-8 gap-1.5 px-3"
      disabled={busy}
      onClick={onClick}
      title="Add this recipient for this mailbox. Your firewall sends a code first."
      data-testid="request-email-always-allow"
    >
      <ShieldCheck className="h-3.5 w-3.5" />
      Always allow
    </Button>
  );
}

/** The code panel and any error, under the card's buttons. */
export function EmailAlwaysAllowPanel({
  requestId,
  target,
  change,
}: {
  requestId: string;
  target: { recipient: string; mailbox: string };
  change: ReturnType<typeof useEmailAlwaysAllow>["change"];
}) {
  return (
    <>
      {change.pending ? (
        <RulesCodePanel
          id={`email-always-${requestId}`}
          pending={change.pending}
          code={change.code}
          busy={change.busy}
          onCode={change.setCode}
          onConfirm={(cancel) => void change.confirm(cancel)}
          label={`Always allow ${target.recipient} from ${mailboxText(target.mailbox)}`}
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
