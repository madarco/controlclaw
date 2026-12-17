import Link from "next/link";
import { ArrowRight, Plus, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { getSession } from "@/lib/auth";
import { hasPermission } from "@/lib/permissions";
import { runGetAgentQuota } from "../lib/agent-quota.server";
import { AgentsListView } from "./AgentsListView";
import { NewAgentTrigger } from "./NewAgentTrigger";
import { newAgentLabel } from "@/app/(vm)/lib/adopted";
import { CreateSeveralTrigger } from "./CreateSeveralTrigger";
import { AgentBatchList } from "./AgentBatchList";
import { listAgentBatches } from "../lib/agent-batch.server";
import { adoptionStateForPage } from "@/app/(vm)/lib/adopt.server";
import { dockerAgentsEnabled } from "@/lib/docker-agents";
import { dockerHostsWithAgents } from "@/app/(vm)/lib/docker/docker-hosts.server";

/** "A", "A and B", "A, B and C". */
function listOf(names: string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

export default async function AgentsPage() {
  const session = await getSession();
  const quota = await runGetAgentQuota(session.organizationId);
  const canManage = hasPermission(session.memberRole, "manageAgents");
  const batches = canManage ? await listAgentBatches(session.organizationId) : [];
  // Bulk create makes agents ControlClaw creates: not in an organization whose firewall it runs
  // itself (all created or all adopted, docs/plans/byoc.md §17).
  const adoption = await adoptionStateForPage(session.organizationId, session.memberRole);
  const adoptedOrg = adoption?.firewall === "adopted";
  // A self-hosted console with agents in Docker: the line names the servers they run on, with a link
  // to Private cloud for those who manage it (docs/features/private-cloud.md).
  const servers = dockerAgentsEnabled() ? await dockerHostsWithAgents(session.organizationId) : [];
  const sub = servers.length ? (
    <span data-testid="agents-private-cloud">
      They run on {listOf(servers)}.{" "}
      {hasPermission(session.memberRole, "manageFirewall") && (
        <Link href="/settings/private-cloud" className="inline-flex items-center gap-[3px] font-medium whitespace-nowrap text-brand-ink hover:underline">
          Private cloud <ArrowRight className="size-[13px]" />
        </Link>
      )}
    </span>
  ) : undefined;

  return (
    <ConsolePage>
      <AgentsListView
        initialQuota={quota}
        canManage={canManage}
        adoption={adoption}
        sub={sub}
        actions={
          canManage ? (
            <>
              {adoptedOrg ? null : (
              <CreateSeveralTrigger>
                {/* Icon only on a phone, so the switch and both buttons share one line. */}
                <Button variant="outline" className="h-[38px] gap-[7px] rounded-[10px] px-[11px] sm:px-[15px]" aria-label="Bulk create" title="Bulk create" data-tour="bulk-create">
                  <Users className="h-[15px] w-[15px]" />
                  <span className="hidden sm:inline">Bulk create</span>
                </Button>
              </CreateSeveralTrigger>
              )}
              <NewAgentTrigger initialQuota={quota} adopted={adoptedOrg} here={adoption?.here ?? null}>
                <Button variant="brand" className="h-[38px] gap-[7px] rounded-[10px] px-[15px]">
                  <Plus className="h-[15px] w-[15px]" />
                  {newAgentLabel(adoptedOrg)}
                </Button>
              </NewAgentTrigger>
            </>
          ) : null
        }
      />
      <AgentBatchList batches={batches} />
    </ConsolePage>
  );
}
