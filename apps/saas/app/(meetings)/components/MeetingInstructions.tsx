"use client";
import { useState } from "react";
import { MEETING_ORDERS_EXAMPLE, MEETING_ORDERS_MAX } from "@controlclaw/meetings/archive";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { StatusLine } from "@/app/(dashboard)/components/console-ui";
import { cn } from "@/lib/utils";
import type { InstructionsFailure, MeetingInstructionsView } from "../lib/meeting-instructions.server";

/** Why the last instructions were not written, and what to do: nothing of that change was applied. */
export const INSTRUCTIONS_FAILURE: Record<InstructionsFailure, string> = {
  changed: "The meeting instructions changed on the agent while the code was on its way, so nothing was saved. Read them, then save again.",
  waiting: "This agent has not started yet, so nothing was saved. Wait a minute, then save again.",
  no_code: "New meeting instructions need a confirmation code, and nobody is approved on a chat for codes yet. Approve someone on Channels, then save again.",
  failed: "The agent didn’t write the meeting instructions, so nothing was saved. Check that it is running, then save again.",
  characters: "The meeting instructions have invisible or control characters the confirmation code’s message can’t show, so nothing was saved. Retype the lines you pasted, then save again.",
  too_long: "The meeting instructions are too long for the confirmation code’s message, which must show all of them. Nothing was saved. Shorten them, then save again.",
};

/** Longer instructions may not fit in the code message, which must show every line. */
const FITS_IN_MESSAGE = 3000;

/**
 * The meeting instructions on the Meetings tab (console-v3 unit 11): one line of them under
 * "Follow instructions", and a dialog to edit them. The dialog only changes the form; the save bar
 * sends them, and the firewall asks for a code before the agent writes them.
 *
 * `value`: the text in the form (the agent's, a change waiting for its code, or an edit).
 */
export function MeetingInstructions({
  view,
  value,
  onChange,
  locked,
  waitingForCode,
  confirming = false,
  onConfirm,
  demoOpen = false,
}: {
  view: MeetingInstructionsView;
  value: string;
  /** `version`: the agent's instructions the edit started from. */
  onChange: (text: string, version: string) => void;
  /** Saving confirms instructions changed outside the console. */
  confirming?: boolean;
  onConfirm?: () => void;
  locked: boolean;
  waitingForCode: boolean;
  /** Demos: the dialog starts open. */
  demoOpen?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(demoOpen ? value : null);
  const current = view.current;
  const unreadable = !current && !view.pending;
  const empty = !value.trim();
  const canEdit = !locked && !!current && !current.waiting;
  const firstLine = value.split("\n").find((l) => l.trim())?.trim() ?? "";
  return (
    <div className="grid gap-2" data-testid="meeting-instructions">
      {view.hidden ? (
        <p className="text-[12.5px] text-ink-3" data-testid="meeting-instructions-hidden">
          {view.hidden.exists ? "This agent has meeting instructions. Only owners and admins can read them." : "No instructions yet: the agent only saves notes."}
        </p>
      ) : unreadable ? (
        <p className="text-[12.5px] text-ink-3">The agent keeps the instructions. Start it to read or change them here.</p>
      ) : current?.waiting ? (
        <p className="rounded-[10px] bg-ask-soft px-3 py-2 text-[12.5px] text-ask-fg">
          This agent hasn’t started yet, so it has no instructions file. Wait a minute; the example instructions
          appear here a few seconds later.
        </p>
      ) : (
        <button
          type="button"
          disabled={!canEdit}
          onClick={() => setDraft(value)}
          className="flex w-full min-w-0 items-center gap-3 rounded-[9px] border border-line bg-bg-2 px-3 py-2.5 text-left text-[13px] enabled:hover:border-line-2 disabled:cursor-default"
          data-testid="meeting-instructions-open"
        >
          {empty ? (
            <span className="min-w-0 flex-1 text-ink-3">{canEdit ? "Write instructions…" : "No instructions: the agent only saves notes."}</span>
          ) : (
            <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-ink">{firstLine}</span>
          )}
          {canEdit && <span className="shrink-0 font-medium text-ink underline underline-offset-2">{empty ? "Write" : "Edit"}</span>}
        </button>
      )}
      {waitingForCode && view.pending !== null && (
        <p className="text-[12.5px] text-ink-3">The agent writes the new instructions once you enter the confirmation code.</p>
      )}
      {!waitingForCode && current?.changedOutside && (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-ask-fg" data-testid="meeting-instructions-outside">
          <span className="min-w-0 flex-1 basis-60">
            {confirming ? "Save to confirm the instructions as they are now." : "Changed outside the console, by the agent or in Files. Read them, then confirm or edit them."}
          </span>
          {canEdit && !confirming && onConfirm && (
            <Button variant="outline" size="sm" onClick={onConfirm} data-testid="meeting-instructions-confirm">
              Confirm instructions
            </Button>
          )}
        </p>
      )}
      {view.failure && (
        <StatusLine tone="err" data-testid="meeting-instructions-failure">
          {INSTRUCTIONS_FAILURE[view.failure]}
        </StatusLine>
      )}

      <Dialog open={draft !== null} onOpenChange={(o) => !o && setDraft(null)}>
        <DialogContent className="sm:max-w-[580px]" data-testid="meeting-instructions-dialog">
          <DialogHeader>
            <DialogTitle>Meeting instructions</DialogTitle>
            <DialogDescription>
              What the agent does once a meeting’s notes are saved. Requests from the meeting wait for your approval unless you allow them here.
            </DialogDescription>
          </DialogHeader>
          <div className="grid min-w-0 gap-2">
            <Textarea
              value={draft ?? ""}
              onChange={(e) => setDraft(e.target.value)}
              maxLength={MEETING_ORDERS_MAX}
              rows={8}
              autoFocus
              spellCheck={false}
              placeholder="Write what the agent should do after each meeting."
              className="min-h-[140px] bg-surface font-mono text-[12.5px] leading-[1.55]"
              data-testid="meeting-instructions-text"
            />
            <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
              <small className="min-w-0 flex-1 basis-60 text-[12px] leading-snug text-ink-3">
                {(draft?.length ?? 0) > FITS_IN_MESSAGE
                  ? "The confirmation code’s message shows the whole text, so long instructions may not fit. Keep them under about 3,000 characters."
                  : "Kept on the agent in ControlClaw’s instructions, outside its working folder. Saving them needs a confirmation code."}
              </small>
              <span className={cn("font-mono text-[12px] text-ink-3", (draft?.length ?? 0) >= MEETING_ORDERS_MAX && "text-block-fg")}>
                {draft?.length ?? 0} / {MEETING_ORDERS_MAX}
              </span>
            </div>
          </div>
          <DialogFooter className="gap-2 sm:justify-between">
            <Button variant="ghost" disabled={draft === MEETING_ORDERS_EXAMPLE} onClick={() => setDraft(MEETING_ORDERS_EXAMPLE)}>
              Use the example
            </Button>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" onClick={() => setDraft(null)}>
                Cancel
              </Button>
              <Button
                disabled={draft === value}
                onClick={() => {
                  onChange(draft ?? "", current?.version ?? "");
                  setDraft(null);
                }}
                data-testid="meeting-instructions-done"
              >
                Done
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
