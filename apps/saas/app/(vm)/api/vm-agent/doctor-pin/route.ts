import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { hashBootstrapToken, timingSafeEqualHex } from "@/app/(vm)/lib/crypto";

/** First boot only: Ansible learns the firewall identity before any agent process can edit it. */
export async function POST(request: Request) {
  const bearer = request.headers.get("authorization");
  if (!bearer?.startsWith("Bearer ") || bearer.length > 1024) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const body = await request.json().catch(() => null);
  if (!body || typeof body.vmId !== "string" || body.vmId.length > 80) return Response.json({ error: "Invalid request" }, { status: 400 });
  const agent = await db.query.vm.findFirst({ where: eq(vm.id, body.vmId) });
  if (!agent || agent.role !== "openclaw" || !agent.secured || agent.vmPublicKey || !agent.bootstrapTokenHash || !agent.bootstrapTokenExpiresAt || agent.bootstrapTokenExpiresAt.getTime() <= Date.now() || !timingSafeEqualHex(hashBootstrapToken(bearer.slice(7).trim()), agent.bootstrapTokenHash)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const firewall = await db.query.vm.findFirst({ where: and(eq(vm.organizationId, agent.organizationId), eq(vm.role, "mitm")), columns: { vmPublicKey: true } });
  if (!firewall?.vmPublicKey) return Response.json({ error: "Firewall identity is not ready" }, { status: 503 });
  return Response.json({ publicKey: firewall.vmPublicKey }, { headers: { "cache-control": "no-store" } });
}
