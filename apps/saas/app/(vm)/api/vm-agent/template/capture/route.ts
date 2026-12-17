import { authenticateVm } from "@/app/(vm)/lib/vm-auth";
import { captureBodySchema } from "@/app/(templates)/lib/template-capture.schema";
import { recordCapture } from "@/app/(templates)/lib/template-capture.server";
import { skillCaptureBodySchema } from "@/app/(skills)/lib/skill-capture.schema";
import { recordSkillCapture } from "@/app/(skills)/lib/skill-capture.server";

/** A draft is a template's files as JSON: at most 256 KB of text, with room for the envelope. */
const MAX_BODY_BYTES = 640 * 1024;

/**
 * Save as template (docs/features/agent-templates.md): the agent's own setup, sent because an
 * owner or admin asked this agent for it. Signed with the agent's key like every `/api/vm-agent/*`
 * call, and taken only for the request that is waiting: an agent cannot hand in a draft by itself.
 */
export async function POST(request: Request) {
  let vmRow;
  try {
    vmRow = (await authenticateVm(request)).vm;
  } catch {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return Response.json({ error: "Too large" }, { status: 413 });
  // Read up to the limit and no further: the size is not taken on the sender's word.
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    size += part.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader?.cancel().catch(() => undefined);
      return Response.json({ error: "Too large" }, { status: 413 });
    }
    chunks.push(part.value);
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return Response.json({ error: "Bad request" }, { status: 400 });
  }
  // One skill of the agent's own, asked for by name (skill-capture.server.ts): its own shape and its own record.
  if (json && typeof json === "object" && "skill" in json) {
    const skill = skillCaptureBodySchema.safeParse(json);
    if (!skill.success) return Response.json({ error: "Bad request" }, { status: 400 });
    const taken = await recordSkillCapture(vmRow, skill.data);
    return taken === "ok" ? Response.json({ ok: true }) : Response.json({ error: "Not expected" }, { status: 400 });
  }
  const parsed = captureBodySchema.safeParse(json);
  if (!parsed.success) return Response.json({ error: "Bad request" }, { status: 400 });
  const outcome = await recordCapture(vmRow, parsed.data);
  return outcome === "ok" ? Response.json({ ok: true }) : Response.json({ error: "Not expected" }, { status: 400 });
}
