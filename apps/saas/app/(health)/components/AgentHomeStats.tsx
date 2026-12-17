"use client";

import { useEffect, useState } from "react";
import { orpc } from "@/lib/orpc.client";
import type { EgressCounts } from "@/app/(activity)/lib/stats";
import type { AgentTimeline } from "../lib/agent-stats";
import type { AgentResourcesView } from "../lib/health.schema";
import { useLatestResources } from "../lib/resources-store";
import { StatCards } from "./StatCards";
import { SessionTimeline } from "./SessionTimeline";
import { useResourceHistory } from "./ResourceHistoryCards";

/** Counts and the timeline come from the console's own rows: once a minute is as fresh as they get. */
const READ_MS = 60_000;
/** An agent whose server is not running has no CPU or memory to report. */
const OFF: AgentResourcesView = { state: "off" };

/**
 * The agent's Home tab: Requests today, Blocked today, CPU and Memory cards, and the Last 12 hours
 * timeline (docs/plans/agent-stats.md, steps 1 to 3; docs/features/agent-stats.md). Read when the
 * tab opens and every minute while the page is visible. CPU and Memory have the agent's last 24
 * hours of samples, and their number now is the reading of the meters under the cards
 * (`AgentResourceMeters`), which ask the agent while it is `reachable`.
 */
export function AgentHomeStats({ vmId, reachable }: { vmId: string; reachable: boolean }) {
  const [counts, setCounts] = useState<EgressCounts | null>(null);
  const [timeline, setTimeline] = useState<AgentTimeline | null>(null);
  // The meters under the cards read the agent; the cards show their reading.
  const resources = useLatestResources(vmId);
  const history = useResourceHistory(vmId);

  useEffect(() => {
    let gone = false;
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
    const read = async () => {
      if (reading) return;
      clearTimeout(timer);
      reading = true;
      if (document.visibilityState === "visible") {
        // Each on its own: a timeline that fails to load leaves the cards up, and the other way round.
        await Promise.all([
          orpc.agentStats.cards({ vmId, timeZone }).then((c) => !gone && setCounts(c), () => undefined),
          orpc.agentStats.timeline({ vmId }).then((t) => !gone && setTimeline(t), () => undefined),
        ]);
      }
      reading = false;
      if (!gone) timer = setTimeout(read, READ_MS);
    };
    void read();
    const onVisible = () => document.visibilityState === "visible" && void read();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      gone = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [vmId]);

  return (
    <div className="mt-[18px] flex flex-col gap-3.5">
      <StatCards counts={counts} resources={reachable ? resources : OFF} history={history} />
      <SessionTimeline timeline={timeline} />
    </div>
  );
}
