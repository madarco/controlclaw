"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { orpc } from "@/lib/orpc.client";
import { AI_CATEGORY_LABEL, AI_FALSE_ALARM_NOTE_MAX, type AiFindingCategory } from "@/app/(mitm)/lib/egress-ai.schema";
import type { ActivityRow } from "../lib/activity.schema";

type FalseAlarm = NonNullable<ActivityRow["falseAlarm"]>;

function errorMessage(err: unknown, fallback: string): string {
  const m = (err as { message?: string })?.message;
  return m && !m.startsWith("Internal") ? m : fallback;
}

/**
 * False alarm on a finding row (docs/features/ai-firewall-review.md#false-alarms): saved for this
 * agent or every agent, it closes the findings it covers and tells the review the host and kind of
 * finding are expected. A row already marked says so, with Undo for owners and admins.
 */
export function FalseAlarmButton({ falseAlarm, agent, canManage, onChanged }: { falseAlarm: FalseAlarm; agent: string | null; canManage: boolean; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  if (falseAlarm.markedId) {
    const markedId = falseAlarm.markedId;
    return (
      <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[12px] text-ink-2" data-testid="activity-false-alarm-marked">
        <span className="rounded-full bg-bg-2 px-[7px] py-0.5 text-[11px] font-medium">False alarm</span>
        {canManage ? (
          <button
            type="button"
            disabled={busy}
            className="font-medium text-brand hover:underline disabled:opacity-50"
            onClick={async () => {
              setBusy(true);
              try {
                await orpc.egress.removeAiFalseAlarm({ id: markedId });
                toast.success(`Undone. The review judges ${falseAlarm.host} as before.`);
                onChanged();
              } catch (err) {
                toast.error(errorMessage(err, "Couldn’t undo it. Try again."));
              } finally {
                setBusy(false);
              }
            }}
            data-testid="activity-false-alarm-undo"
          >
            Undo
          </button>
        ) : null}
      </span>
    );
  }
  if (!canManage) return null;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="shrink-0 whitespace-nowrap text-[12.5px] font-medium text-brand hover:underline"
        data-testid="activity-false-alarm"
      >
        False alarm
      </button>
      {open ? (
        <FalseAlarmDialog
          falseAlarm={falseAlarm}
          agent={agent}
          busy={busy}
          onClose={() => setOpen(false)}
          onSubmit={async (scope, note) => {
            setBusy(true);
            try {
              const r = await orpc.egress.addAiFalseAlarm({
                host: falseAlarm.host,
                category: falseAlarm.category as AiFindingCategory,
                vmId: scope === "agent" ? falseAlarm.vmId : null,
                note,
              });
              toast.success(r.dismissed === 1 ? "Marked as a false alarm. 1 finding closed." : `Marked as a false alarm. ${r.dismissed} findings closed.`);
              setOpen(false);
              onChanged();
            } catch (err) {
              toast.error(errorMessage(err, "Couldn’t save the false alarm. Try again."));
            } finally {
              setBusy(false);
            }
          }}
        />
      ) : null}
    </>
  );
}

/** The dialog alone, for the demo: what is saved, for which agents, and an optional note. */
export function FalseAlarmDialog({
  falseAlarm,
  agent,
  busy,
  onClose,
  onSubmit,
}: {
  falseAlarm: FalseAlarm;
  agent: string | null;
  busy: boolean;
  onClose: () => void;
  onSubmit: (scope: "agent" | "all", note: string) => void;
}) {
  // A finding whose agent is gone can only be marked for every agent.
  const [scope, setScope] = useState<"agent" | "all">(falseAlarm.vmId ? "agent" : "all");
  const [note, setNote] = useState("");
  const what = AI_CATEGORY_LABEL[falseAlarm.category as AiFindingCategory] ?? falseAlarm.category;
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="sm:max-w-[520px]" data-testid="false-alarm-dialog">
        <DialogHeader>
          <DialogTitle>Mark as a false alarm</DialogTitle>
          <DialogDescription>
            “{what}” on <span className="font-mono break-all">{falseAlarm.host}</span> is expected. AI Log Review is told so, and a repeat becomes
            less likely. It still checks {falseAlarm.host}: blocked or failed requests, large uploads and other kinds of problem can still be
            flagged. The findings this covers are closed.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <div>
            <Label>For</Label>
            <RadioGroup className="mt-1.5 space-y-2" value={scope} onValueChange={(v) => setScope(v as "agent" | "all")}>
              <label className="flex items-start gap-2.5 text-[13.5px] text-ink">
                <RadioGroupItem value="agent" className="mt-0.5" disabled={!falseAlarm.vmId} data-testid="false-alarm-scope-agent" />
                <span className={falseAlarm.vmId ? "min-w-0 break-words" : "min-w-0 break-words opacity-60"}>This agent{agent ? ` (${agent})` : ""}</span>
              </label>
              <label className="flex items-start gap-2.5 text-[13.5px] text-ink">
                <RadioGroupItem value="all" className="mt-0.5" data-testid="false-alarm-scope-all" />
                <span>All agents</span>
              </label>
            </RadioGroup>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="false-alarm-note">Note (optional)</Label>
            <Input
              id="false-alarm-note"
              value={note}
              maxLength={AI_FALSE_ALARM_NOTE_MAX}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Our agents use ChatGPT for research."
              data-testid="false-alarm-note"
            />
            <span className="text-[12px] text-ink-2">Shown in the list of false alarms. Not sent to the AI.</span>
          </div>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="brand" disabled={busy} onClick={() => onSubmit(scope, note.trim())} data-testid="false-alarm-submit">
            {busy ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : null}
            Mark as false alarm
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
