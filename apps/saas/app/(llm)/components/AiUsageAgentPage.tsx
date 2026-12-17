import { notFound } from "next/navigation";
import { requirePagePermission } from "@/lib/page-guard";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { readAiUsage } from "../lib/ai-usage.server";
import { AiUsageAgentView } from "./AiUsageAgentView";

/** `/dashboard/ai-usage/<agentId>`: one agent's spend (docs/features/ai-usage.md); `?month=2026-10` for an earlier month. */
export default async function AiUsageAgentPage({ params, searchParams }: { params: Promise<{ agentId: string }>; searchParams: Promise<{ month?: string | string[] }> }) {
  const session = await requirePagePermission("viewAgents");
  const [{ agentId }, query] = await Promise.all([params, searchParams]);
  // A repeated `?month=` arrives as a list: only a single value is a month.
  const month = typeof query.month === "string" ? query.month : undefined;
  const [org, mine] = await Promise.all([
    readAiUsage(session.organizationId, session.memberRole, { month }),
    readAiUsage(session.organizationId, session.memberRole, { agentId, month }),
  ]);
  const agents = org.entities.filter((e) => e.src === "agent" && !e.deleted);
  if (!agents.some((a) => a.id === agentId)) notFound();
  const orgAgentTokens = org.cells.filter((c) => c.e !== "fw").reduce((t, c) => t + c.inp + c.out + c.cached, 0);
  return (
    <ConsolePage>
      <AiUsageAgentView data={mine} agentId={agentId} agents={agents.map((a) => ({ id: a.id, name: a.name }))} orgAgentTokens={orgAgentTokens} />
    </ConsolePage>
  );
}
