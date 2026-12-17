import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { SkillImportLive } from "@/app/(skills)/components/SkillsPage";

/** Importing a skill from ClawHub or GitHub into the organization's skills. Owners and admins. */
export default async function ImportSkillPage() {
  const session = await getSession();
  if (!mayApply(session.memberRole)) redirect("/dashboard/skills");
  return (
    <ConsolePage data-testid="skill-import-page">
      <SkillImportLive />
    </ConsolePage>
  );
}
