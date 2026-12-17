import { notFound, redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { getOrgTemplate } from "@/app/(templates)/lib/org-templates.server";
import { isOrgTemplateId } from "@/app/(templates)/lib/system-templates";
import { OrgTemplateDetail } from "@/app/(templates)/components/OrgTemplateDetail";

export default async function TemplatePage({ params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (!mayApply(session.memberRole)) redirect("/dashboard");
  const { id } = await params;
  const template = isOrgTemplateId(id) ? await getOrgTemplate(session, id).catch(() => null) : null;
  if (!template) notFound();
  return (
    <ConsolePage data-testid="org-template-page">
      <OrgTemplateDetail template={template} />
    </ConsolePage>
  );
}
