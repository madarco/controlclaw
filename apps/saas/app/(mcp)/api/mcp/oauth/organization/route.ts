import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { member } from "@/lib/db/schema/auth";
import { orgPickCookie } from "@/lib/mcp/org-pick";

const bodySchema = z.object({ organizationId: z.string().min(1) });

/**
 * The organization picker's one write: make the chosen organization the session's active one (the
 * consent is tied to it) and remember the pick for the rest of this OAuth flow.
 */
export async function POST(request: Request) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return Response.json({ error: "Not signed in" }, { status: 401 });
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Invalid input" }, { status: 400 });

  const [membership] = await db
    .select({ id: member.id })
    .from(member)
    .where(and(eq(member.userId, session.user.id), eq(member.organizationId, parsed.data.organizationId)))
    .limit(1);
  if (!membership) return Response.json({ error: "Not a member" }, { status: 403 });

  const result = await auth.api.setActiveOrganization({
    headers: request.headers,
    body: { organizationId: parsed.data.organizationId },
    asResponse: true,
  });
  if (!result.ok) return Response.json({ error: "Could not switch organization" }, { status: 500 });

  const headers = new Headers({ "Content-Type": "application/json" });
  for (const cookie of result.headers.getSetCookie()) headers.append("Set-Cookie", cookie);
  headers.append("Set-Cookie", orgPickCookie(session.session.id));
  return new Response(JSON.stringify({ ok: true }), { headers });
}
