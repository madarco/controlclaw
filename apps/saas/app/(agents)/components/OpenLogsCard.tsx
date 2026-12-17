"use client";

import { useState } from "react";
import { ExternalLink, ScrollText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { orpc } from "@/lib/orpc.client";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";

/**
 * Logs for an agent that serves its own log (`logs_page`, docs/plans/browser-enrollment.md §7): it
 * opens in a new tab on the agent, read with that browser's session there, so the log does not pass
 * through ControlClaw. The same new-tab pattern as Files and Screen.
 */
export function OpenLogsCard({ vmId, hostname }: { vmId: string; hostname: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="rounded-xl border border-line bg-surface px-5 py-6 text-center" data-testid="open-logs-card">
      <div className="mx-auto mb-3 grid h-10 w-10 place-items-center rounded-full bg-bg text-ink-2">
        <ScrollText className="h-5 w-5" />
      </div>
      <p className="mx-auto max-w-[52ch] text-pretty text-[13.5px] text-ink-2">
        The log opens in a new tab on <span className="break-all font-mono text-[12.5px] text-ink">{hostname}</span>. It can contain what people wrote to your agent. Your
        browser reads it straight from the agent, so it never passes through ControlClaw.
      </p>
      <Button
        className="mt-4"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          await openInNewTab(() => orpc.vm.openAgentLogs({ id: vmId }), "Couldn’t open the agent’s logs");
          setBusy(false);
        }}
        data-testid="open-logs"
      >
        <ExternalLink className="h-[15px] w-[15px]" />
        Open logs
      </Button>
    </div>
  );
}
