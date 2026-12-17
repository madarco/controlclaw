import { authenticateVm } from "@/app/(vm)/lib/vm-auth";
import { bundleForAgent } from "@/app/(templates)/lib/template-bundle.server";
import { ORG_TEMPLATE_ID } from "@/app/(templates)/lib/system-templates";
import { isNotesPayloadId } from "@controlclaw/templates/notes-directory";
import { isSkillPayloadId } from "@controlclaw/templates/skill-payload";
import { skillPayloadForAgent } from "@/app/(skills)/lib/skill-installs.server";

/**
 * The files of one of the organization's own templates, for the agent that was given it
 * (docs/features/agent-templates.md), or of one skill of its directory (docs/features/skills.md). Signed with the agent's own key like every `/api/vm-agent/*`
 * call. Answers only for the template this agent has, is previewing or is applying; anything else
 * is 404, the same answer as for a template that does not exist.
 */
export async function GET(request: Request) {
  let vmRow;
  try {
    vmRow = (await authenticateVm(request)).vm;
  } catch {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const template = new URL(request.url).searchParams.get("template") ?? "";
  // One skill of the organization's directory (`sks-…`), or one set of its shared notes (`snt-…`):
  // larger than a template may be, so it is its own payload. Only a skill recorded for this agent, while its hand-out is open.
  if (isSkillPayloadId(template) || isNotesPayloadId(template)) {
    const payload = await skillPayloadForAgent(vmRow, template);
    return payload ? Response.json(payload, { headers: { "cache-control": "no-store" } }) : Response.json({ error: "Not found" }, { status: 404 });
  }
  if (!ORG_TEMPLATE_ID.test(template)) return Response.json({ error: "Bad request" }, { status: 400 });
  const bundle = await bundleForAgent(vmRow, template);
  if (!bundle) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json(bundle, { headers: { "cache-control": "no-store" } });
}
