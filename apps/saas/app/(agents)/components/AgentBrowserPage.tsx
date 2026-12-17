import Link from "next/link";
import { notFound } from "next/navigation";
import { and, eq } from "drizzle-orm";
import { ArrowLeft } from "lucide-react";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { getSession } from "@/lib/auth";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { agentHostname } from "../lib/agent-domain";
import { AgentBrowserPanel } from "./AgentBrowserPanel";

/** `/dashboard/agents/[id]/browser`: the agent's Chrome window, live and interactive. */
export default async function AgentBrowserPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getSession();
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, id), eq(vm.organizationId, session.organizationId), eq(vm.role, "openclaw")),
    columns: { id: true, name: true, domainSuffix: true, transportName: true, status: true },
    with: { config: { columns: { metadata: true } } },
  });
  if (!row) notFound();

  const displayName = (row.config?.metadata as { displayName?: string } | null)?.displayName || row.name;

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
        serifAccent="browser"
        sub={`A real Chrome window running on ${agentHostname(row)}. Sign in to the sites your agent needs: they stay signed in, and the agent uses this same window.`}
      />
      <AgentBrowserPanel
        vmId={row.id}
        agentName={displayName ?? row.name ?? "This agent"}
        hostname={agentHostname(row)}
        reachable={row.status === "running"}
      />
    </ConsolePage>
  );
}
