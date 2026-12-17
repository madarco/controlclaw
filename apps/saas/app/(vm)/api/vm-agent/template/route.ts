import { authenticateVm } from "@/app/(vm)/lib/vm-auth";
import { templateReportBodySchema } from "@/app/(templates)/lib/template-run.schema";
import { recordTemplateReport, templateAssignment } from "@/app/(templates)/lib/template-run.server";
import { ORG_FEATURE } from "@/app/(templates)/lib/template-apply.server";
import { BUNDLES_FEATURE, STEPS2_FEATURE } from "@/app/(templates)/lib/system-templates";
import { skillsStartReportSchema } from "@/app/(skills)/lib/skill-installs.schema";
import { INSTALL_FEATURE, NOTES_INSTALL_FEATURE, skillInstallFor } from "@/app/(skills)/lib/skill-apply.server";
import { SKILL_CAPTURE_FEATURE, skillCaptureFor } from "@/app/(skills)/lib/skill-capture.server";
import { NOTES_FEATURE, recordSkillsReport, START_FEATURE } from "@/app/(skills)/lib/skill-installs.server";

const MAX_BODY_BYTES = 64 * 1024;

/**
 * The agent's side of applying a template (docs/features/agent-templates.md). GET: which template
 * this agent was given, with its note. POST: how applying it, or checking it, went. Signed with the
 * agent's own key like every `/api/vm-agent/*` call; an agent can only ask and report for itself.
 */
async function authed(request: Request) {
  try {
    return (await authenticateVm(request)).vm;
  } catch {
    return null;
  }
}

export async function GET(request: Request) {
  const vmRow = await authed(request);
  if (!vmRow) return Response.json({ error: "Unauthorized" }, { status: 401 });
  // What the asking software says it can do, next to what the box last reported: a box that was
  // just updated asks before its report arrives. Its own word about itself, signed with its key.
  // `can=templates_org,templates_steps2,skills_start`: only the features this route knows are taken from it.
  const said = (new URL(request.url).searchParams.get("can") ?? "").split(",");
  const can = [ORG_FEATURE, STEPS2_FEATURE, BUNDLES_FEATURE, START_FEATURE, NOTES_FEATURE, INSTALL_FEATURE, NOTES_INSTALL_FEATURE].filter((feature) => said.includes(feature));
  const asking = can.length ? { ...vmRow, software: { ...vmRow.software, features: [...(vmRow.software?.features ?? []), ...can] } } : vmRow;
  const assignment = await templateAssignment(asking);
  // The agent has not said what its software can do yet: it asks again on its next round.
  if (assignment === "not-yet") return Response.json({ error: "Not yet" }, { status: 503, headers: { "retry-after": "120" } });
  // A skill somebody is installing on this running agent: it prepares it, and installs it only with
  // its firewall's ticket (skill-apply.server.ts). Nothing here makes it install.
  const install = await skillInstallFor(asking).catch(() => null);
  // One skill of its own that an owner or admin asked it to send, after confirming what is read
  // (skill-capture.server.ts). Only to software that says it reads one skill and nothing else.
  const skillCapture = said.includes(SKILL_CAPTURE_FEATURE) ? await skillCaptureFor(vmRow.id).catch(() => null) : null;
  return Response.json({ ...assignment, ...(install ? { install } : {}), ...(skillCapture ? { skillCapture } : {}) });
}

export async function POST(request: Request) {
  const vmRow = await authed(request);
  if (!vmRow) return Response.json({ error: "Unauthorized" }, { status: 401 });
  // A declared size past the limit is refused without reading; a body with no declared size (sent
  // in chunks) is read only up to the limit.
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return Response.json({ error: "Too large" }, { status: 413 });
  const text = await readBounded(request, MAX_BODY_BYTES);
  if (text === null) return Response.json({ error: "Too large" }, { status: 413 });
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return Response.json({ error: "Bad request" }, { status: 400 });
  }
  // A new agent's report on the skills it started with: its own shape, and its own rules.
  if ((json as { kind?: unknown } | null)?.kind === "skills") {
    const skills = skillsStartReportSchema.safeParse(json);
    if (!skills.success) return Response.json({ error: "Bad request" }, { status: 400 });
    return (await recordSkillsReport(vmRow, skills.data)) === "ok" ? Response.json({ ok: true }) : Response.json({ error: "Not expected" }, { status: 400 });
  }
  const parsed = templateReportBodySchema.safeParse(json);
  if (!parsed.success) return Response.json({ error: "Bad request" }, { status: 400 });
  const outcome = await recordTemplateReport(vmRow, parsed.data);
  if (outcome === "too-many") return Response.json({ error: "Too many reports" }, { status: 429 });
  // Not something this agent may report now (no template, no request waiting). Said as refused, so the agent does not send it again.
  if (outcome === "ignored") return Response.json({ error: "Not expected" }, { status: 400 });
  return Response.json({ ok: true });
}

/** The body as text, or null once it has passed `max` bytes. Stops reading there. */
async function readBounded(request: Request, max: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
