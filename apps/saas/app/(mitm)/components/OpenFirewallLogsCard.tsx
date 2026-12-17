"use client";

import { useState } from "react";
import Link from "next/link";
import { ExternalLink, ScrollText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { orpc } from "@/lib/orpc.client";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";

/**
 * Opens the firewall's own Logs page in a new tab on the firewall (docs/features/firewall-logs.md).
 * The firewall checks this browser and reads its journals itself, so the logs do not pass through
 * ControlClaw. The same new-tab pattern as an agent's Logs.
 */
export function OpenFirewallLogsCard({ hostname, needsUpdate = null }: { hostname: string | null; needsUpdate?: string | null }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="rounded-xl border border-line bg-surface px-5 py-6 text-center" data-testid="open-firewall-logs-card">
      <div className="mx-auto mb-3 grid h-10 w-10 place-items-center rounded-full bg-bg text-ink-2">
        <ScrollText className="h-5 w-5" />
      </div>
      <p className="mx-auto max-w-[56ch] text-pretty text-[13.5px] text-ink-2">
        The logs open in a new tab on{" "}
        {hostname ? <span className="break-all font-mono text-[12.5px] text-ink">{hostname}</span> : "your firewall"}: every service on it, and its last
        update. They can name the sites your agents reach, so they are read on the firewall and never pass through ControlClaw.
      </p>
      {needsUpdate ? (
        <div className="mt-4 flex flex-col items-center gap-3" data-testid="open-firewall-logs-update">
          <p className="max-w-[56ch] text-pretty text-[13.5px] font-medium text-ask" role="status">
            {needsUpdate}
          </p>
          <Button asChild variant="outline">
            <Link href="/dashboard/firewall">Go to the Firewall page</Link>
          </Button>
        </div>
      ) : (
        <>
          <Button
            className="mt-4"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError(null);
              await openInNewTab(() => orpc.firewall.openLogs(), "Couldn’t open the firewall’s logs", setError);
              setBusy(false);
            }}
            data-testid="open-firewall-logs"
          >
            <ExternalLink className="h-[15px] w-[15px]" />
            Open logs
          </Button>
          {error ? (
            <p className="mx-auto mt-3 max-w-[56ch] text-pretty text-[13px] text-block" role="alert" data-testid="open-firewall-logs-error">
              {error}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
