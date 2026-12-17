import { notFound } from "next/navigation";
import { ORPCError } from "@orpc/server";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { requirePagePermission } from "@/lib/page-guard";
import { getAgentBatch } from "../lib/agent-batch.server";
import { AgentBatchView } from "./AgentBatchView";

export default async function AgentBatchPage({ params }: { params: Promise<{ batchId: string }> }) {
  const { batchId } = await params;
  // Owners and admins only, like making one: a row that never became an agent still has a name and a note.
  const session = await requirePagePermission("manageAgents", "/dashboard/agents");
  const view = await getAgentBatch(session.organizationId, session.memberRole, batchId).catch((error) => {
    if (error instanceof ORPCError && error.code === "NOT_FOUND") notFound();
    throw error;
  });
  return (
    <ConsolePage>
      <PageHead title="Agents created together" sub="Each agent in this batch, its progress and its template." />
      <AgentBatchView batchId={batchId} initial={view} />
    </ConsolePage>
  );
}
