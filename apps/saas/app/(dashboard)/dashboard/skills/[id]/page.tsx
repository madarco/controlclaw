import { notFound } from "next/navigation";
import { getSession } from "@/lib/auth";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { SKILL_ID } from "@/app/(skills)/lib/org-skills.schema";
import { getOrgSkill } from "@/app/(skills)/lib/org-skills.server";
import { SkillDetailLive } from "@/app/(skills)/components/SkillsPage";
import { notFoundAsNull } from "@/app/(skills)/lib/not-found";

/** One of the organization's skills. Every member reads it. */
export default async function SkillPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  const { id } = await params;
  const skill = SKILL_ID.test(id) ? await getOrgSkill(session.organizationId, id).catch(notFoundAsNull) : null;
  if (!skill) notFound();
  return (
    <ConsolePage data-testid="skill-page">
      <SkillDetailLive skill={skill} canManage={mayApply(session.memberRole)} />
    </ConsolePage>
  );
}
