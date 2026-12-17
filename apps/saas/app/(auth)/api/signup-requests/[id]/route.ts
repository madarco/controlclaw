import { signupRequestStatus } from "@/app/(auth)/lib/signup-request.server";

export const runtime = "nodejs";

/** Whether the person finished the sign-up an agent asked for: `pending`, `completed` or `expired`. */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const status = await signupRequestStatus((await params).id);
  if (!status) return Response.json({ ok: false, error: "not_found" }, { status: 404 });
  return Response.json({ ok: true, ...status });
}
