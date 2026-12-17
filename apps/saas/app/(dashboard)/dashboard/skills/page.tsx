import { getSession } from "@/lib/auth";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { listBuiltinSkills, listOrgSkills } from "@/app/(skills)/lib/org-skills.server";
import { SkillsDirectory } from "@/app/(skills)/components/SkillsDirectory";

/** The skills directory: ControlClaw's skills and the organization's own. Every member reads it; owners and admins change it. */
export default async function SkillsPage() {
  const session = await getSession();
  return (
    <ConsolePage data-testid="skills-page">
      <SkillsDirectory controlclaw={listBuiltinSkills()} organization={await listOrgSkills(session.organizationId)} canManage={mayApply(session.memberRole)} />
    </ConsolePage>
  );
}
