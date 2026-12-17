import { poolPublicFactsSchema } from "@/app/(vm)/lib/ready-pool-public";
import { z } from "zod";
import { pollReadyPool, PoolEnrollmentDenied } from "@/app/(vm)/lib/ready-pool-claim";

const requestSchema = z.object({ boxId: z.string().min(1).max(64), protocol: z.literal(2), ready: z.boolean(), facts: poolPublicFactsSchema.optional() }).strict();
export async function POST(request: Request) {
  const headers = { "Cache-Control": "no-store" };
  const auth = request.headers.get("authorization");
  if (!auth?.match(/^Bearer [a-f0-9]{64}$/)) return Response.json({ error: "Unauthorized" }, { status: 401, headers });
  if (Number(request.headers.get("content-length")) > 12000) return Response.json({ error: "Invalid request" }, { status: 400, headers });
  try {
    const text = await request.text();
    if (text.length > 12000) return Response.json({ error: "Invalid request" }, { status: 400, headers });
    const parsed = requestSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return Response.json({ error: "Invalid request" }, { status: 400, headers });
    return Response.json(await pollReadyPool(parsed.data, auth.slice(7)), { headers });
  } catch (error) {
    if (error instanceof PoolEnrollmentDenied) return Response.json({ error: "Unauthorized" }, { status: 401, headers });
    if (error instanceof SyntaxError) return Response.json({ error: "Invalid request" }, { status: 400, headers });
    // Never log the request, Authorization, or a delivery payload.
    return Response.json({ error: "Enrollment unavailable" }, { status: 503, headers });
  }
}
