import { notFound, redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { getTemplateProposal } from "@/app/(templates)/lib/template-proposal.server";
import { TemplateProposalLive } from "@/app/(templates)/components/OrgTemplatesPage";

/** One proposed update to a template, from a Doctor repair. Owners and admins. */
export default async function TemplateProposalPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (!mayApply(session.memberRole)) redirect("/dashboard");
  const { id } = await params;
  const proposal = /^[a-z0-9]{8,64}$/.test(id) ? await getTemplateProposal(session, id).catch(() => null) : null;
  if (!proposal) notFound();
  return (
    <ConsolePage data-testid="template-proposal-page">
      <TemplateProposalLive proposal={proposal} />
    </ConsolePage>
  );
}
