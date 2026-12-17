import Link from "next/link";
import { notFound } from "next/navigation";
import { and, eq } from "drizzle-orm";
import { ArrowLeft } from "lucide-react";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { getSession } from "@/lib/auth";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { agentHostname } from "../lib/agent-domain";
import { OpenLogsCard } from "./OpenLogsCard";

/** `/dashboard/agents/[id]/logs`: the agent's OpenClaw log, read live from its box. */
export default async function AgentLogsPage({ params }: { params: Promise<{ id: string }> }) {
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
    <div className="mx-auto max-w-[1180px] px-6 pt-[30px] pb-24 md:px-9">
      <Link
        href="/dashboard/agents"
        className="mb-4 inline-flex items-center gap-1.5 text-[13px] font-medium text-ink-2 hover:text-ink"
      >
        <ArrowLeft className="h-[14px] w-[14px]" />
        Agents
      </Link>
      <PageHead
        title={displayName ?? row.name ?? "Agent"}
        serifAccent="logs"
        sub={`The OpenClaw gateway log on ${agentHostname(row)}, read on the agent itself. Nothing here passes through ControlClaw.`}
      />
      {/* The log is read on the agent, through a firewall-checked Open, not through this server (browser-enrollment.md §7). */}
      <OpenLogsCard vmId={row.id} hostname={agentHostname(row)} />
    </div>
  );
}
