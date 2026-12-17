import { authenticateVm } from "@/app/(vm)/lib/vm-auth";
import { doctorUploadSchema } from "@/app/(doctor)/lib/doctor.schema";
import { DoctorRefused, ingestDoctorMetadata } from "@/app/(doctor)/lib/doctor.server";
import { ORPCError } from "@orpc/server";
export async function POST(request: Request) {
  let box;
  try {
    box = (await authenticateVm(request)).vm;
  } catch {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (box.role !== "mitm")
    return Response.json({ error: "Forbidden" }, { status: 403 });
  if (Number(request.headers.get("content-length")) > 8192)
    return Response.json({ error: "Metadata too large" }, { status: 413 });
  const raw = await request.text();
  if (Buffer.byteLength(raw) > 8192)
    return Response.json({ error: "Metadata too large" }, { status: 413 });
  let body;
  try {
    body = doctorUploadSchema.parse(JSON.parse(raw));
  } catch {
    return Response.json({ error: "Invalid metadata" }, { status: 400 });
  }
  try {
    return Response.json(await ingestDoctorMetadata(box, body));
  } catch (error) {
    // The firewall ends the repair on this answer and stops sending it (mitm-agent doctor-runner.ts).
    if (error instanceof DoctorRefused)
      return Response.json({ error: "Refused", refused: true }, { status: 403 });
    if (
      error instanceof ORPCError &&
      ["NOT_FOUND", "FORBIDDEN"].includes(error.code)
    )
      return Response.json({ error: "Session not found" }, { status: 404 });
    throw error;
  }
}
