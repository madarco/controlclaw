import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { authenticateVm } from "@/app/(vm)/lib/vm-auth";
import { handleHostname } from "@/app/(agents)/lib/agent-domain";

export async function POST(request: Request) {
  let identity: Awaited<ReturnType<typeof authenticateVm>>;
  try { identity = await authenticateVm(request); } catch { return new Response(null, { status: 401 }); }
  const text = await request.text();
  if (text.length > 512) return new Response(null, { status: 413 });
  let hostname: unknown;
  try { hostname = JSON.parse(text).hostname; } catch { return new Response(null, { status: 400 }); }
  if (!identity.vm.transportName || hostname !== handleHostname(identity.vm)) return new Response(null, { status: 409 });
  await db.update(vm).set({ handleCertificateReadyAt: new Date() }).where(and(eq(vm.id, identity.vmId),
    eq(vm.vmPublicKey, identity.vm.vmPublicKey!), isNull(vm.handleCertificateReadyAt)));
  return Response.json({ ok: true });
}
