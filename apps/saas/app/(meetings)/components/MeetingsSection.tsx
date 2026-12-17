"use client";
import dynamic from "next/dynamic";
import { Video } from "lucide-react";
import { meetingsOff } from "@controlclaw/meetings";
import { Sec, StatusLine } from "@/app/(dashboard)/components/console-ui";
import type { MeetingsView } from "../lib/meetings.server";
import { MeetingControlsButton, meetingControlsHint } from "./MeetingControlsButton";
import { MeetingsSkeleton } from "./MeetingsTabStates";

/**
 * The tab's body, its code fetched only when the tab is opened; it then reads the meeting settings
 * itself (`orpc.meetings.get`), so the rest of the agent page never waits for them.
 */
const MeetingsTab = dynamic(() => import("./MeetingsTab").then((m) => m.MeetingsTab), {
  ssr: false,
  loading: () => <MeetingsSkeleton />,
});

/**
 * The agent page's Meetings tab: Meeting controls (the agent's own page) at the top, then the
 * settings. `children` replaces the settings on demo pages, to show the loading states.
 */
export function MeetingsSection({
  vmId,
  canManage,
  running,
  live = true,
  initial,
  openclaw,
  reportedOff,
  children,
}: {
  vmId: string;
  canManage: boolean;
  running: boolean;
  /** Demo pages pass false: nothing is fetched, nothing opens. */
  live?: boolean;
  /** Demo pages only: the settings, instead of reading them. */
  initial?: MeetingsView;
  /** The OpenClaw the agent runs, when it has said: an OpenClaw newer than the Meet patch has no meetings. */
  openclaw?: string | null;
  /** Whether the agent reports meetings off (`BoxSoftwareView.meetingsOff`), read before its OpenClaw version. */
  reportedOff?: boolean;
  children?: React.ReactNode;
}) {
  const off = meetingsOff(openclaw, reportedOff);
  return (
    <Sec
      id="meetings"
      icon={Video}
      title="Meetings"
      sub="Joins Google Meet as a guest and keeps the captions, notes and action items on this agent."
      data-testid="agent-section-meetings"
      right={<MeetingControlsButton vmId={vmId} canManage={canManage} running={running} live={live} />}
    >
      {off ? (
        <StatusLine tone="warn" data-testid="agent-meetings-off">
          <strong>Meetings are off on this agent.</strong> It has no Google Meet support yet, so it won’t join any. You can still save these settings. Meetings come back with a later update.
        </StatusLine>
      ) : null}
      <p className="-mt-1 text-[13px] text-ink-2" data-testid="agent-meetings-section-line">
        {meetingControlsHint(canManage, running, off)}
      </p>
      {children ?? <MeetingsTab vmId={vmId} initial={initial} live={live} />}
    </Sec>
  );
}
