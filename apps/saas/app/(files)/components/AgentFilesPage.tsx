import Link from "next/link";
import { notFound } from "next/navigation";
import { and, eq } from "drizzle-orm";
import { ArrowLeft } from "lucide-react";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { getSession } from "@/lib/auth";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { agentPagesOrigin, agentHostname, sharesConsoleSite } from "@/app/(agents)/lib/agent-domain";
import { AgentFilesPanel } from "./AgentFilesPanel";

/** `/dashboard/agents/[id]/files`: the agent's workspace, read from the box by your own browser. */
export default async function AgentFilesPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getSession();
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, id), eq(vm.organizationId, session.organizationId), eq(vm.role, "openclaw")),
    columns: { id: true, name: true, domainSuffix: true, transportName: true, status: true },
    with: { config: { columns: { metadata: true } } },
  });
  if (!row) notFound();

  const displayName = (row.config?.metadata as { displayName?: string } | null)?.displayName || row.name;
  const hostname = agentHostname(row);

  return (
    <ConsolePage>
      <Link
        href={`/dashboard/agents/${row.id}`}
        className="mb-4 inline-flex items-center gap-1.5 text-[13px] font-medium text-ink-2 hover:text-ink"
      >
        <ArrowLeft className="h-[14px] w-[14px]" />
        {displayName ?? "Agent"}
      </Link>
      <PageHead
        title={displayName ?? row.name ?? "Agent"}
        serifAccent="files"
        sub={`Everything in the agent’s home directory on ${hostname}. Your browser reads it straight from the box, so nothing you open here passes through ControlClaw.`}
      />
      <AgentFilesPanel
        vmId={row.id}
        hostname={hostname}
        origin={agentPagesOrigin(row)}
        agentName={displayName ?? row.name ?? "This agent"}
        canWrite={hasPermission((session.memberRole ?? "") as MemberRole, "manageAgents")}
        reachable={row.status === "running"}
        sameSite={sharesConsoleSite(row)}
      />
    </ConsolePage>
  );
}
