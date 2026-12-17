"use client";

import { useEffect, useState } from "react";
import { formatDistanceToNowStrict } from "date-fns";
import { Bug } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { Card, Sec } from "@/app/(dashboard)/components/console-ui";
import { StatusPill } from "@/app/(dashboard)/components/StatusPill";
import { STATUS_LABEL, type SupportReportRow } from "../lib/support-reports.schema";
import { SEVERITY_LABEL, severityTone, statusTone } from "../lib/support-reports.ui";

/**
 * The bug reports an agent filed with ControlClaw's team, on its Doctor tab
 * (docs/features/bug-reports.md). Read only: the agent files and follows up, our team answers in
 * the admin panel. Owners and admins only; the parent leaves it out for members.
 *
 * `live={false}` (the demo page) renders `initial` and calls nothing.
 */
/** How many show before "Show all". */
export const BUG_REPORTS_SHOWN = 5;

export function AgentBugReports({ vmId, initial, live = true }: { vmId: string; initial?: SupportReportRow[]; live?: boolean }) {
  const [rows, setRows] = useState<SupportReportRow[] | null>(initial ?? null);
  const [all, setAll] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!live) return;
    let active = true;
    void orpc.supportReports
      .list({ vmId })
      .then((r) => {
        if (active) setRows(r.reports);
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
    };
  }, [vmId, live]);

  return (
    <Sec id="bug-reports" icon={Bug} title="Bug reports" sub="What this agent reported to ControlClaw’s team, and our replies." data-testid="agent-bug-reports">
      {error ? (
        <p className="m-0 text-sm text-ink-2">Couldn’t load the bug reports. Reload this page to try again.</p>
      ) : rows === null ? (
        <p className="m-0 text-sm text-ink-2">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="m-0 text-sm text-ink-2" data-testid="agent-bug-reports-empty">
          None yet. When this agent finds a bug in ControlClaw, it reports it to us and the report shows here.
        </p>
      ) : (
        <>
          <Card>
            <ul className="m-0 list-none divide-y divide-line p-0">
              {(all ? rows : rows.slice(0, BUG_REPORTS_SHOWN)).map((r) => (
                <li key={r.id} className="min-w-0 px-4 py-3" data-testid={`agent-bug-report-${r.id}`}>
                  <div className="break-words text-[14px] font-medium text-ink">{r.title}</div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] text-ink-2">
                    <StatusPill tone={statusTone(r.status)} className="text-[12px]">
                      {STATUS_LABEL[r.status]}
                    </StatusPill>
                    <StatusPill tone={severityTone(r.severity)} dot={false} className="text-[12px]">
                      {SEVERITY_LABEL[r.severity]}
                    </StatusPill>
                    <span>
                      Reported {formatDistanceToNowStrict(new Date(r.createdAt), { addSuffix: true })} · updated {formatDistanceToNowStrict(new Date(r.lastActivityAt), { addSuffix: true })}
                    </span>
                  </div>
                  {r.lastReply ? (
                    <div className="mt-2 rounded-[10px] border border-line bg-bg-2 px-3 py-2 text-[13px] text-ink">
                      <div className="mb-0.5 text-[11.5px] font-medium uppercase tracking-[0.04em] text-ink-2">ControlClaw replied</div>
                      <div className="line-clamp-4 whitespace-pre-wrap break-words">{r.lastReply.body}</div>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          </Card>
          {rows.length > BUG_REPORTS_SHOWN ? (
            <div className="mt-2">
              <Button variant="ghost" size="sm" onClick={() => setAll(!all)} data-testid="agent-bug-reports-all">
                {all ? "Show fewer" : `Show all (${rows.length})`}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </Sec>
  );
}
