import { notFound } from "next/navigation";
import { SKILL_NAME } from "@controlclaw/templates/skill-names";
import { getSession } from "@/lib/auth";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { getBuiltinSkill } from "@/app/(skills)/lib/org-skills.server";
import { SkillDetailLive } from "@/app/(skills)/components/SkillsPage";

/** One of ControlClaw's skills, as this release ships it. Every member reads it. */
export default async function ControlClawSkillPage({ params }: { params: Promise<{ name: string }> }) {
  const session = await getSession();
  const { name } = await params;
  let skill: ReturnType<typeof getBuiltinSkill> | null = null;
  try {
    skill = SKILL_NAME.test(name) ? getBuiltinSkill(name) : null;
  } catch {
    skill = null;
  }
  if (!skill) notFound();
  return (
    <ConsolePage data-testid="skill-page">
      <SkillDetailLive skill={skill} canManage={mayApply(session.memberRole)} />
    </ConsolePage>
  );
}
