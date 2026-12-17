"use client";
import { ExternalLink, Video } from "lucide-react";
import { Button } from "@/components/ui/button";
import { orpc } from "@/lib/orpc.client";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";

/**
 * Opens the agent's own Meetings page (`/__cc/meetings` on the box) through the enrolled-browser
 * Open flow: joining a call, switching mode, stopping it and the notes all live there. A refusal
 * from the server (agent or firewall too old, no firewall, firewall not answering) shows as a toast
 * with its reason; a browser that is not enrolled yet is asked for a code on the box's side.
 */
export function MeetingControlsButton({
  vmId,
  canManage,
  running,
  live = true,
  header = false,
  testId = "meeting-controls-open",
}: {
  vmId: string;
  canManage: boolean;
  running: boolean;
  /** Demo pages pass false: the button does nothing. */
  live?: boolean;
  /** The agent page's header: an outline "Meeting" button beside Watch and Files. */
  header?: boolean;
  testId?: string;
}) {
  const reason = !canManage
    ? "Only owners and admins can open Meeting controls."
    : !running
      ? "Start the agent to open Meeting controls."
      : undefined;
  return (
    <Button
      size={header ? "default" : "sm"}
      variant={header ? "outline" : "default"}
      disabled={!!reason}
      title={reason}
      aria-label={header ? "Meeting controls" : undefined}
      data-testid={testId}
      onClick={() => {
        if (!live) return;
        void openInNewTab(
          () => orpc.meetings.open({ vmId }),
          "Couldn’t open Meeting controls. Update the agent and firewall, and check that both are running.",
        );
      }}
    >
      {header ? (
        <>
          <Video className="h-4 w-4" />
          <span className="max-sm:sr-only">Meeting</span>
        </>
      ) : (
        <>
          Meeting controls
          <ExternalLink className="h-3.5 w-3.5" />
        </>
      )}
    </Button>
  );
}

/** The line under the Meetings header: where calls actually happen, or why the button is off. */
export function meetingControlsHint(canManage: boolean, running: boolean, off = false): string {
  // Meetings off (an OpenClaw the Meet patch does not know): nothing joins, but earlier notes stay.
  if (off) return "Transcripts and notes from earlier meetings are on the agent’s own page: press Meeting controls.";
  if (!running) return "Start the agent to join calls. Joining, switching mode and the transcripts are on the agent’s own page.";
  if (!canManage) return "Owners and admins join calls and read transcripts on the agent’s own page.";
  return "Join calls, switch mode, stop and read transcripts on the agent’s own page: press Meeting controls.";
}
