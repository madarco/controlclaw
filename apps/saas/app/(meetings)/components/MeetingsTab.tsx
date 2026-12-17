"use client";
import { useCallback, useEffect, useState } from "react";
import { orpc } from "@/lib/orpc.client";
import type { MeetingsView } from "../lib/meetings.server";
import { MeetingsPanel } from "./MeetingsPanel";
import { MeetingsLoadError, MeetingsSkeleton } from "./MeetingsTabStates";

/**
 * The body of an agent's Meetings tab. The settings page loads this with `next/dynamic`, and only
 * when the tab is opened, so the meeting settings are read then and not on every page load.
 *
 * `initial` and `live={false}` are for demo pages: nothing is fetched and nothing polls.
 */
export function MeetingsTab({ vmId, initial, live = true }: { vmId: string; initial?: MeetingsView; live?: boolean }) {
  const [view, setView] = useState<MeetingsView | null>(initial ?? null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => {
    orpc.meetings
      .get({ vmId })
      .then(setView)
      .catch((error) => {
        console.error("meetings load failed", error);
        setFailed(true);
      });
  }, [vmId]);
  useEffect(() => {
    if (live && !initial) load();
  }, [live, initial, load]);
  if (failed)
    return (
      <MeetingsLoadError
        onRetry={() => {
          setFailed(false);
          load();
        }}
      />
    );
  if (!view) return <MeetingsSkeleton />;
  return <MeetingsPanel initial={view} live={live} />;
}
