import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { getSession } from "@/lib/auth";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { runListAgentConnectors } from "../lib/connectors.server";
import { AgentIntegrationsPanel } from "./AgentIntegrationsPanel";
import { runListAgentMcpServers } from "../lib/mcp-servers.server";
import { AgentMcpServersPanel } from "./AgentMcpServersPanel";

/** `/dashboard/agents/[id]/integrations`: which of the org's connected apps this agent may use. */
export default async function AgentIntegrationsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getSession();
  let initial;
  let mcp;
  try {
    [initial, mcp] = await Promise.all([
      runListAgentConnectors(session.organizationId, id, session.memberRole ?? ""),
      runListAgentMcpServers(session.organizationId, id, session.memberRole ?? "").catch((error) => {
        console.error("mcpServers.listAgent failed", error);
        return null;
      }),
    ]);
  } catch {
    notFound();
  }

  return (
    <div className="mx-auto max-w-[1180px] px-6 pt-[30px] pb-24 md:px-9">
      <Link href="/dashboard/agents" className="mb-4 inline-flex items-center gap-1.5 text-[13px] font-medium text-ink-2 hover:text-ink">
        <ArrowLeft className="h-[14px] w-[14px]" />
        Agents
      </Link>
      <PageHead
        title={initial.vm.displayName || initial.vm.name}
        serifAccent="apps"
        sub="Choose which of your organization’s apps and MCP servers this agent may use. It reaches them through your firewall, which stores the credentials. Removing one here ends its access at once."
      />
      <AgentIntegrationsPanel initial={initial} />
      {mcp ? (
        <div className="mt-8">
          <AgentMcpServersPanel initial={mcp} />
        </div>
      ) : null}
    </div>
  );
}
