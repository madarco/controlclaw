import { getSession } from "@/lib/auth";
import { hasPermission } from "@/lib/permissions";
import { runListActivity } from "../lib/activity.rpc";
import { ActivityLog } from "./ActivityLog";
import type { SourceFilter } from "../lib/activity.schema";

/** The views a link can open on (`/dashboard/activity?tab=findings`, from the findings email). */
const TABS = ["decisions", "network", "tools", "runs", "findings", "connectors", "brain", "mcp"] as const satisfies readonly SourceFilter[];

export default async function ActivityPage({ searchParams }: { searchParams?: Promise<{ tab?: string }> }) {
  const session = await getSession();
  const tab = (await searchParams)?.tab;
  const source: SourceFilter = (TABS as readonly string[]).includes(tab ?? "") ? (tab as SourceFilter) : "decisions";
  const initial = await runListActivity(session.organizationId, {
    source,
    verdict: "all",
    q: "",
    limit: 25,
    offset: 0,
  }, session.memberRole);

  return (
    <div className="mx-auto max-w-[1180px] px-6 pt-[30px] pb-24 md:px-9">
      <ActivityLog initial={initial} initialSource={source} canMarkFalseAlarms={hasPermission(session.memberRole, "manageEgressRules")} />
    </div>
  );
}
