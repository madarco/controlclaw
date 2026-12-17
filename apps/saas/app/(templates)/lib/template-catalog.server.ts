import "server-only";
import { ORPCError } from "@orpc/server";
import type { MemberRole } from "@/lib/permissions";
import { orgTemplateChoices, orgTemplateSnapshot } from "./org-templates.server";
import { CREATE_TEMPLATE_IDS, DEV_TEMPLATE_IDS, devTemplatesAllowed, isOrgTemplateId, runsSentence, systemTemplate, TEMPLATE_NAMES, templateRuns } from "./system-templates";
import { mayApply } from "./apply-grant.server";

/**
 * The templates as a tool lists them (docs/features/mcp.md, "Agents and templates"): names, steps
 * and to-do lists. Never a file's content, a script or a setting's value: those are read on the
 * Templates page, by a person.
 */

const systemIds = (): string[] => [...CREATE_TEMPLATE_IDS, ...(devTemplatesAllowed() ? DEV_TEMPLATE_IDS : [])];

export async function listTemplateCatalog(organizationId: string, memberRole: MemberRole) {
  // Empty for a member: the organization's own are for those who may apply one.
  const own = await orgTemplateChoices(organizationId, memberRole);
  return [
    ...systemIds().flatMap((id) => {
      const template = systemTemplate(id);
      return template ? [{ id, name: TEMPLATE_NAMES[id]?.name ?? id, about: TEMPLATE_NAMES[id]?.sub ?? "", steps: template.steps.length, organizations: false, version: null as string | null }] : [];
    }),
    ...own.map((t) => ({ id: t.id, name: t.name, about: t.sub, steps: t.template.steps.length, organizations: true, version: t.hash })),
  ];
}

export async function getTemplateCatalog(organizationId: string, memberRole: MemberRole, id: string) {
  const snapshot = isOrgTemplateId(id) && mayApply(memberRole) ? await orgTemplateSnapshot(organizationId, id) : null;
  const template = snapshot?.template ?? (systemIds().includes(id) ? systemTemplate(id) : null);
  if (!template) throw new ORPCError("NOT_FOUND", { message: "No template with that id." });
  return {
    id,
    name: snapshot?.name ?? TEMPLATE_NAMES[id]?.name ?? id,
    organizations: !!snapshot,
    /** For one of the organization's own: the hash that names its files. `agents_create_several` asks for it. */
    version: snapshot?.hash ?? null,
    about: template.description,
    steps: template.steps.map((s) => ({ id: s.id, title: s.title ?? s.id, kind: s.kind, ...(s.optional ? { optional: true } : {}) })),
    afterwards: (template.todo ?? []).map((t) => ({ title: t.title, why: t.why })),
    /** What one of the organization's own runs or writes on the agent, in a sentence. The files are on the Templates page. */
    runs: snapshot ? runsSentence(templateRuns(snapshot)) : null,
  };
}
