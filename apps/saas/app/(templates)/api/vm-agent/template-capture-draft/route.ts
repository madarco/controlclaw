import { ORPCError } from "@orpc/server";
import { authenticateVm } from "@/app/(vm)/lib/vm-auth";
import { CAPTURE_SESSION_BODY_BYTES, captureSessionBodySchema } from "@/app/(templates)/lib/template-capture.schema";
import { CaptureRefused, ingestCaptureSession } from "@/app/(templates)/lib/template-capture.server";

/**
 * A firewall sends the template a capture session wrote, after a person pressed Send on its page.
 * The body is untrusted from end to end (template-capture.schema.ts); the organization is the one
 * the firewall's token belongs to and nothing in the body. What is kept is a draft for an owner to
 * open in the editor for an hour: nothing is saved as a template and nothing is applied.
 *
 * A refusal the person can do something about is a 422 with a `message` the firewall shows them.
 */
export async function POST(request: Request) {
  let box;
  try {
    box = (await authenticateVm(request)).vm;
  } catch {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (box.role !== "mitm") return Response.json({ error: "Forbidden" }, { status: 403 });
  if (Number(request.headers.get("content-length")) > CAPTURE_SESSION_BODY_BYTES) return Response.json({ error: "Too large" }, { status: 413 });
  const raw = await request.text();
  if (Buffer.byteLength(raw) > CAPTURE_SESSION_BODY_BYTES) return Response.json({ error: "Too large" }, { status: 413 });
  let body;
  try {
    body = captureSessionBodySchema.parse(JSON.parse(raw));
  } catch {
    return Response.json({ error: "Invalid draft", message: "ControlClaw could not read the draft: it is not in the form of a template's files." }, { status: 400 });
  }
  try {
    return Response.json(await ingestCaptureSession(box, body));
  } catch (error) {
    if (error instanceof CaptureRefused) return Response.json({ error: "Refused", message: error.message, ...(error.replace ? { replace: true } : {}) }, { status: error.replace ? 409 : 422 });
    if (error instanceof ORPCError && error.code === "FORBIDDEN") return Response.json({ error: "Forbidden" }, { status: 403 });
    console.error("[templates] a capture session's draft could not be stored", { box: box.id });
    return Response.json({ error: "Failed" }, { status: 500 });
  }
}
