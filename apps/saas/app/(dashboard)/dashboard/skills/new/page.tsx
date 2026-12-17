import { redirect } from "next/navigation";
import { SKILL_NAME } from "@controlclaw/templates/skill-names";
import { getSession } from "@/lib/auth";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { STARTER_SKILL, type SkillFileData } from "@/app/(skills)/lib/org-skills.schema";
import { getBuiltinSkill } from "@/app/(skills)/lib/org-skills.server";
import { SkillEditorLive } from "@/app/(skills)/components/SkillsPage";
import { skillCaptureDraft } from "@/app/(skills)/lib/skill-capture.server";

/** A copy starts under its own name: a skill cannot have the name of one that comes with every agent. Only the name line inside the front matter block is changed. */
function renamed(files: SkillFileData[], name: string): SkillFileData[] {
  return files.map((f) => {
    const front = f.path === "SKILL.md" ? /^---\r?\n[\s\S]*?\r?\n---/.exec(f.content)?.[0] : undefined;
    return front ? { ...f, content: front.replace(/^name:[ \t]*.*$/m, `name: ${name}-copy`) + f.content.slice(front.length) } : f;
  });
}

/** Writing a new skill: from the starter file, or from a copy of one of ControlClaw's (`?copy=`). Owners and admins. */
export default async function NewSkillPage({ searchParams }: { searchParams: Promise<{ copy?: string; fromAgent?: string }> }) {
  const session = await getSession();
  if (!mayApply(session.memberRole)) redirect("/dashboard/skills");
  const { copy, fromAgent } = await searchParams;
  // A draft an agent sent of a skill it wrote (`?fromAgent=<agent id>`): its files, marked as the agent's. Nothing is saved by opening it.
  if (fromAgent) {
    const draft = /^[a-z0-9]{8,64}$/.test(fromAgent) ? await skillCaptureDraft({ userId: session.userId, organizationId: session.organizationId, memberRole: session.memberRole }, fromAgent).catch(() => null) : null;
    return (
      <ConsolePage data-testid="skill-new-page">
        {draft ? (
          <SkillEditorLive initial={draft.files} editing={draft.existing} fromAgent={{ vmId: draft.vmId, draft: draft.draft, agent: draft.agent, leftOut: draft.leftOut, check: draft.check }} />
        ) : (
          <p className="text-[13px] text-ink-2" data-testid="skill-draft-gone">
            This draft is no longer available. A draft lasts an hour, or until you save or discard it. Ask the agent for the skill again from its Skills tab.
          </p>
        )}
      </ConsolePage>
    );
  }
  let source: ReturnType<typeof getBuiltinSkill> | null = null;
  try {
    source = copy && SKILL_NAME.test(copy) ? getBuiltinSkill(copy) : null;
  } catch {
    source = null;
  }
  return (
    <ConsolePage data-testid="skill-new-page">
      <SkillEditorLive initial={source ? renamed(source.files, source.name) : STARTER_SKILL} copyOf={source?.name ?? null} />
    </ConsolePage>
  );
}
