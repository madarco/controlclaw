"use client";

import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { StatusLine } from "@/app/(dashboard)/components/console-ui";
import type { FirewallForgottenView } from "../lib/firewall-forgotten";

/**
 * The notice's first sentence. It names the PREVIOUS firewall and the day it went (the row's
 * `created_at`): by the time anyone reads this the organisation usually has a new one, and "Your
 * firewall was deleted" read as if that one were gone.
 */
export function forgottenLead(since: string): string {
  const day = new Date(since).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  return `Your previous firewall was deleted on ${day}, with the keys and accounts stored on it.`;
}

/**
 * What went with a deleted firewall, said once on the Overview (T-109).
 *
 * The firewall is the only place an organisation's keys, bot tokens and accounts are kept, so when
 * it is deleted with the last agent they are gone. Each item links to where it is set up again and
 * drops off the list once it is; "Got it" hides the rest.
 */
export function FirewallForgottenNotice({ view, canDismiss }: { view: NonNullable<FirewallForgottenView>; canDismiss: boolean }) {
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState(false);
  if (hidden) return null;
  const dismiss = async () => {
    setBusy(true);
    try {
      await orpc.firewall.dismissForgotten();
      setHidden(true);
    } catch {
      toast.error("Couldn’t hide this notice. Try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <StatusLine
      tone="warn"
      data-testid="overview-firewall-forgotten"
      right={
        canDismiss ? (
          <Button variant="outline" size="sm" onClick={dismiss} disabled={busy}>
            Got it
          </Button>
        ) : null
      }
    >
      {forgottenLead(view.since)} Add {view.items.length === 1 ? "this" : "these"} again:{" "}
      {view.items.map((item, i) => (
        <span key={`${item.kind}:${item.id}`}>
          {i > 0 ? ", " : ""}
          <Link href={item.href} className="font-semibold text-ink underline underline-offset-2 [overflow-wrap:anywhere]">
            {item.name}
          </Link>
        </span>
      ))}
      .
    </StatusLine>
  );
}
