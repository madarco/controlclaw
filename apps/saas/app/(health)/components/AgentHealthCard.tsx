"use client";

import { useCallback, useEffect, useState } from "react";
import { HeartPulse, Loader2 } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { Card, Sec, StatusLine, type Tone } from "@/app/(dashboard)/components/console-ui";
import type { AgentHealthView, HealthLine } from "../lib/health.schema";
import { GrowStorageDialog } from "@/app/(agents)/components/GrowStorageDialog";
import { HealthCheckDialog } from "./HealthCheckDialog";
import { HealthFixes } from "./HealthFixes";

const REFRESH_MS = 20_000;

const HEADLINE: Record<AgentHealthView["overall"], { tone: Tone; text: string }> = {
  ok: { tone: "ok", text: "Everything looks fine" },
  neutral: { tone: "neutral", text: "Nothing to report" },
  warn: { tone: "warn", text: "Something needs a look" },
  err: { tone: "err", text: "Something is wrong" },
};

/** The lines themselves, without fetching. Rendered by the card and by the demo page. */
export function HealthLines({ view, onFixed, onAddStorage }: { view: AgentHealthView; onFixed?: () => void; onAddStorage?: () => void }) {
  return (
    <ul className="flex flex-col divide-y divide-line" data-testid="health-lines">
      {view.lines.map((line: HealthLine) => (
        <li key={line.id} className="px-4 py-[10px]" data-testid={`health-line-${line.id}`} data-tone={line.tone}>
          <StatusLine tone={line.tone} plain>
            <b>{line.title}</b>
            {line.detail ? <span className="block text-[12.5px] text-ink-2">{line.detail}</span> : null}
          </StatusLine>
          {line.tone === "err" || line.tone === "warn" ? (
            <div className="pl-[17px]">
              <HealthFixes vmId={view.vmId} fixes={line.fixes} canManage={view.canManage} onDone={onFixed} onAddStorage={onAddStorage} />
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function AgentHealthSection({
  view,
  loading,
  error,
  onCheck,
  onFixed,
  onAddStorage,
}: {
  view: AgentHealthView | null;
  loading?: boolean;
  error?: boolean;
  onCheck?: () => void;
  onFixed?: () => void;
  onAddStorage?: () => void;
}) {
  const head = view ? HEADLINE[view.overall] : null;
  return (
    <Sec
      id="health"
      icon={HeartPulse}
      title="Health"
      sub="What works and what doesn’t, as seen by ControlClaw and your firewall. Check runs the longer tests."
      right={
        <Button size="sm" variant="outline-surface" onClick={onCheck} disabled={!view} data-testid="health-check">
          Check
        </Button>
      }
      data-testid="agent-health"
    >
      <Card>
        {view && head ? (
          <>
            <div className="flex items-center gap-2 border-b border-line px-4 py-[10px]">
              <StatusLine tone={head.tone} plain data-testid="health-overall">
                <b>{head.text}</b>
              </StatusLine>
              {loading ? <Loader2 className="ml-auto h-3.5 w-3.5 animate-spin text-ink-3" /> : null}
            </div>
            <HealthLines view={view} onFixed={onFixed} onAddStorage={onAddStorage} />
          </>
        ) : (
          <div className="flex items-center gap-2 px-4 py-[14px] text-[13px] text-ink-2" data-testid="health-loading">
            {error ? "Couldn’t check this agent. Reload the page to try again." : (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Checking…
              </>
            )}
          </div>
        )}
      </Card>
    </Sec>
  );
}

/**
 * The quick status at the top of the Doctor tab (docs/features/health-check.md). Loads with the
 * tab, refreshes every 20 s while it is open, and opens the Check dialog.
 */
export function AgentHealthCard({ vmId }: { vmId: string }) {
  const [view, setView] = useState<AgentHealthView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [checking, setChecking] = useState(false);
  // "Add storage" is kept here, not on the line that offers it: a grow clears that line.
  const [storageOpen, setStorageOpen] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setView(await orpc.health.agent({ vmId }));
      setError(false);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [vmId]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, REFRESH_MS);
    return () => clearInterval(t);
  }, [refresh]);

  return (
    <>
      <AgentHealthSection view={view} loading={loading} error={error && !view} onCheck={() => setChecking(true)} onFixed={() => void refresh()} onAddStorage={() => setStorageOpen(true)} />
      <GrowStorageDialog vmId={vmId} open={storageOpen} onOpenChange={setStorageOpen} onGrown={() => void refresh()} />
      {view ? (
        <HealthCheckDialog
          vmId={vmId}
          agentName={view.agentName}
          canManage={view.canManage}
          open={checking}
          onOpenChange={(o) => {
            setChecking(o);
            if (!o) void refresh();
          }}
          onFixed={() => void refresh()}
        />
      ) : null}
    </>
  );
}
