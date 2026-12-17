import { notFound, redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { SKILL_ID } from "@/app/(skills)/lib/org-skills.schema";
import { getOrgSkill } from "@/app/(skills)/lib/org-skills.server";
import { SkillEditorLive } from "@/app/(skills)/components/SkillsPage";
import { notFoundAsNull } from "@/app/(skills)/lib/not-found";

/** Writing the next version of one of the organization's skills. Owners and admins. */
export default async function EditSkillPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  const { id } = await params;
  if (!mayApply(session.memberRole)) redirect(SKILL_ID.test(id) ? `/dashboard/skills/${id}` : "/dashboard/skills");
  const skill = SKILL_ID.test(id) ? await getOrgSkill(session.organizationId, id, { forEdit: true }).catch(notFoundAsNull) : null;
  if (!skill?.id || !skill.version) notFound();
  return (
    <ConsolePage data-testid="skill-edit-page">
      <SkillEditorLive initial={skill.files} editing={{ id: skill.id, name: skill.name, title: skill.title, version: skill.version }} />
    </ConsolePage>
  );
}
