import { z } from "zod";
import { timeZoneSchema } from "@/app/(templates)/lib/template-run.schema";
import type { EgressCounts } from "@/app/(activity)/lib/stats";
import type { RunKind } from "@/app/(activity)/lib/sessions";
import { hasPermission, type MemberRole } from "@/lib/permissions";

/** The agent Home tab's stats (docs/plans/agent-stats.md): shared by the RPCs, the cards and the demo. */

export const agentStatsInputSchema = z.object({
  vmId: z.string().min(1).max(100),
  /** The viewer's zone, so "today" starts at their midnight. */
  timeZone: timeZoneSchema.optional(),
});

export const TIMELINE_HOURS = 12;

export type TimelineBar = {
  kind: RunKind;
  /** ISO. */
  start: string;
  /** ISO; `now` while `running`. */
  end: string;
  running: boolean;
  status: string;
  /** The first line of what the run was asked (step 4); null for a meeting, a call, or a run with none. */
  title?: string | null;
};

export type AgentTimeline = {
  /** ISO: the window is `[from, to)`, `to` being now. */
  from: string;
  to: string;
  /** Oldest first. */
  bars: TimelineBar[];
  /** Share of the window with at least one run going, 0 to 1. Scheduled runs do not count. */
  busy: number;
  /** Runs that finished `succeeded` in the window, without scheduled ones. */
  tasksDone: number;
};

export type AgentCards = EgressCounts;

/** The timeline as `role` may see it: a run's title is the first line of what a person asked, so members get none. */
export function timelineFor(timeline: AgentTimeline, role: MemberRole): AgentTimeline {
  if (hasPermission(role, "viewAgentRequestText")) return timeline;
  return { ...timeline, bars: timeline.bars.map((b) => ({ ...b, title: null })) };
}
