"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Switch } from "@/components/ui/switch";
import { Sec } from "@/app/(dashboard)/components/console-ui";
import { orpc } from "@/lib/orpc.client";
import type { ProblemSettingsView } from "../lib/problems.schema";

/**
 * Settings → Organization: the daily problems email (docs/features/problems.md). On by default;
 * owners and admins can turn it off, with no code, because it stops nothing an agent does.
 */
export function ProblemEmailsSetting({
  initial,
  canEdit,
  save = (emails) => orpc.problems.updateSettings({ emails }),
}: {
  initial: ProblemSettingsView;
  canEdit: boolean;
  /** Injected on the demo page. */
  save?: (emails: boolean) => Promise<ProblemSettingsView>;
}) {
  const [view, setView] = useState(initial);
  const [busy, setBusy] = useState(false);
  const change = async (emails: boolean) => {
    setBusy(true);
    try {
      setView(await save(emails));
      toast.success(emails ? "Problem emails are on" : "Problem emails are off");
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : "Couldn’t save the setting. Try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sec title="Problem emails" data-testid="problem-emails-section">
      <div className="rounded-xl border border-line bg-surface p-4 sm:p-5">
        <label className="flex items-start gap-3">
          <Switch checked={view.emails} disabled={!canEdit || busy} onCheckedChange={(v) => void change(v)} data-testid="problem-emails-switch" className="mt-0.5" />
          <span className="min-w-0 flex-1 text-[13.5px] text-ink-2">
            <b className="font-semibold text-ink">Email owners and admins about problems</b>
            <br />
            When an agent stops working (a refused model key, no credit, a channel or sign-in that stopped, the firewall down), owners and admins get one email, at most once a day.
            {canEdit ? null : " Only an owner or admin can change this."}
          </span>
        </label>
      </div>
    </Sec>
  );
}
