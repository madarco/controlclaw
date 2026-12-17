import { ORPCError } from "@orpc/server";
import { authenticateVm } from "@/app/(vm)/lib/vm-auth";
import { PROPOSAL_BODY_BYTES, templateProposalBodySchema } from "@/app/(templates)/lib/template-proposal.schema";
import { ingestTemplateProposal, ProposalRefused } from "@/app/(templates)/lib/template-proposal.server";

/**
 * A firewall sends what a Doctor repair changed in a template's files, after a person pressed Send
 * on its page. The body is untrusted from end to end (template-proposal.schema.ts); the
 * organization is the one the firewall's token belongs to and nothing in the body. A proposal is
 * kept for an owner to read and is never applied to anything.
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
  if (Number(request.headers.get("content-length")) > PROPOSAL_BODY_BYTES) return Response.json({ error: "Too large" }, { status: 413 });
  const raw = await request.text();
  if (Buffer.byteLength(raw) > PROPOSAL_BODY_BYTES) return Response.json({ error: "Too large" }, { status: 413 });
  let body;
  try {
    body = templateProposalBodySchema.parse(JSON.parse(raw));
  } catch {
    return Response.json({ error: "Invalid proposal", message: "ControlClaw could not read the proposal: it is not in the form of a template's files." }, { status: 400 });
  }
  try {
    return Response.json({ ok: true, ...(await ingestTemplateProposal(box, body)) });
  } catch (error) {
    if (error instanceof ProposalRefused) return Response.json({ error: "Refused", message: error.message }, { status: 422 });
    if (error instanceof ORPCError && error.code === "FORBIDDEN") return Response.json({ error: "Forbidden" }, { status: 403 });
    console.error("[templates] a proposal could not be stored", { box: box.id });
    return Response.json({ error: "Failed" }, { status: 500 });
  }
}
