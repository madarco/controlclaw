import Link from "next/link";
import { requirePagePermission } from "@/lib/page-guard";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { getAgentMail } from "../lib/agentmail.server";
import { AgentMailPanel } from "./AgentMailPanel";
export default async function AgentMailPage({
  searchParams,
}: {
  searchParams: Promise<{ vmId?: string }>;
}) {
  const session = await requirePagePermission("manageIntegrations");
  const initial = await getAgentMail(
    session.organizationId,
    session.memberRole ?? "",
    session.userId,
  );
  return (
    <ConsolePage>
      <Link
        href="/dashboard/integrations"
        className="mb-4 inline-block text-sm text-ink-2"
      >
        ← Integrations
      </Link>
      <PageHead
        title="AgentMail"
        serifAccent="email"
        sub="An inbox for each agent. Email it from your owner address and it replies in the same thread."
      />
      <AgentMailPanel
        initial={initial}
        selectedVmId={(await searchParams).vmId}
      />
    </ConsolePage>
  );
}
