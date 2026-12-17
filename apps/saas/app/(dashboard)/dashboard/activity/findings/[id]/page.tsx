import { notFound } from "next/navigation";
import { getSession } from "@/lib/auth";
import { hasPermission } from "@/lib/permissions";
import { getFindingDetail } from "@/app/(activity)/lib/finding.server";
import { FindingPage } from "@/app/(activity)/components/FindingPage";
import { getFindingSession } from "@/app/(mitm)/lib/log-review-session.server";

/** One AI Log Review finding (docs/features/ai-firewall-review.md#a-findings-page). */
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getSession();
  const [finding, investigation] = await Promise.all([
    getFindingDetail(session.organizationId, id),
    getFindingSession(session.organizationId, id, { canAsk: hasPermission(session.memberRole, "manageFirewall"), canDoctor: hasPermission(session.memberRole, "manageAgents") }),
  ]);
  if (!finding || !investigation) notFound();
  return (
    <div className="mx-auto max-w-[1180px] px-4 pt-[30px] pb-24 sm:px-6 md:px-9">
      <FindingPage finding={finding} session={investigation} canMarkFalseAlarms={hasPermission(session.memberRole, "manageEgressRules")} />
    </div>
  );
}
