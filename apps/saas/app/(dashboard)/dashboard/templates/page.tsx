import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { listOrgTemplates } from "@/app/(templates)/lib/org-templates.server";
import { listTemplateProposals } from "@/app/(templates)/lib/template-proposal.server";
import { OrgTemplatesLive } from "@/app/(templates)/components/OrgTemplatesPage";

/** The organization's own templates. Owners and admins; anyone else is sent back to the console. */
export default async function TemplatesPage() {
  const session = await getSession();
  if (!mayApply(session.memberRole)) redirect("/dashboard");
  return (
    <ConsolePage data-testid="org-templates-page">
      <OrgTemplatesLive initial={await listOrgTemplates(session)} proposals={await listTemplateProposals(session)} />
    </ConsolePage>
  );
}
