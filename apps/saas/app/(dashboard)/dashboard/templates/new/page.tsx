import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { BUNDLE_STARTER_FILES, STARTER_FILES } from "@/app/(templates)/lib/org-templates.schema";
import { getOrgTemplate } from "@/app/(templates)/lib/org-templates.server";
import { captureDraft } from "@/app/(templates)/lib/template-capture.server";
import { proposalDraft } from "@/app/(templates)/lib/template-proposal.server";
import { isOrgTemplateId } from "@/app/(templates)/lib/system-templates";
import { OrgTemplateEditorLive } from "@/app/(templates)/components/OrgTemplatesPage";

/** Writing a new template: from the starter files, from a copy of one the organization has (`?from=`), from a draft an agent sent (`?capture=`), or from a template with a Doctor repair's change in it (`?proposal=`). */
export default async function NewTemplatePage({ searchParams }: { searchParams: Promise<{ from?: string; capture?: string; proposal?: string; kind?: string }> }) {
  const session = await getSession();
  if (!mayApply(session.memberRole)) redirect("/dashboard");
  const { from, capture, proposal, kind } = await searchParams;
  // A proposed update: the template's files with the repair's change in them, opened like any copy. Nothing is saved until the person saves.
  const repaired = proposal && /^[a-z0-9]{8,64}$/.test(proposal) ? await proposalDraft(session, proposal).catch(() => null) : null;
  if (proposal && !repaired) redirect("/dashboard/templates");
  if (repaired)
    return (
      <ConsolePage data-testid="org-template-new-page">
        <OrgTemplateEditorLive initial={{ name: repaired.name, files: repaired.files }} repairOf={{ template: repaired.templateName, step: repaired.step, agent: repaired.agentName }} />
      </ConsolePage>
    );
  // Save as template: the draft an agent sent, kept with that agent until it is saved or an hour has passed.
  const draft = capture && /^[a-z0-9]{8,64}$/.test(capture) ? await captureDraft(session, capture).catch(() => null) : null;
  if (capture && !draft) redirect(`/dashboard/agents/${encodeURIComponent(capture)}`);
  if (draft && capture)
    return (
      <ConsolePage data-testid="org-template-new-page">
        <OrgTemplateEditorLive initial={{ name: draft.name, files: draft.files }} captured={{ vmId: capture, id: draft.id, agent: draft.agent, leftOut: draft.leftOut, agentSays: draft.agentSays, fromAgent: draft.fromAgent, agentPlugins: draft.agentPlugins ?? [], agentSettings: draft.agentSettings ?? [], agentSteps: draft.agentSteps ?? [], ...(draft.fromSession ? { fromSession: draft.fromSession } : {}), base: draft.base }} />
      </ConsolePage>
    );
  const source = isOrgTemplateId(from) ? await getOrgTemplate(session, from).catch(() => null) : null;
  // A copy keeps its kind. The bundles a template uses are not part of what is edited: the console
  // puts them with the template again when it is saved, each as it is then.
  const bundle = source ? source.kind === "bundle" : kind === "bundle";
  const files = source ? source.files.filter((file) => !file.path.startsWith("bundles/")) : bundle ? BUNDLE_STARTER_FILES : STARTER_FILES;
  return (
    <ConsolePage data-testid="org-template-new-page">
      <OrgTemplateEditorLive initial={{ name: source ? `${source.name} (copy)`.slice(0, 60) : "", files }} copyOf={source?.name ?? null} kind={bundle ? "bundle" : "template"} versionOf={source?.kind === "bundle" ? source.id : undefined} />
    </ConsolePage>
  );
}
