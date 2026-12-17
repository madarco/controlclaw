import { and, eq, or } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { readyPoolPair as pair, readyPoolBox as box, readyPoolEvent as event } from "@/lib/db/schema/ready-pool";
import { vm } from "@/lib/db/schema/vm";
import { authenticateVm } from "@/app/(vm)/lib/vm-auth";
import { readyPoolEnvironment } from "@/app/(vm)/lib/ready-pool";

const reportSchema = z.object({ bindings: z.array(z.object({ url: z.string().max(100), thp: z.string().max(100) }).passthrough()).min(1).max(4), certificate: z.literal(true) }).strict();

/** A signed completion report uses the new on-box identity, never the spent enrollment token. */
export async function POST(request: Request) {
  let identity: Awaited<ReturnType<typeof authenticateVm>>;
  try { identity = await authenticateVm(request); } catch { return Response.json({ error: "Unauthorized" }, { status: 401 }); }
  const body = await request.text();
  if (body.length > 4096) return new Response(null, { status: 413 });
  const report = reportSchema.safeParse((() => { try { return JSON.parse(body); } catch { return null; } })());
  if (!report.success) return new Response(null, { status: 400 });
  const environment = readyPoolEnvironment();
  if (!environment) return new Response(null, { status: 404 });
  const accepted = await db.transaction(async (tx) => {
    const [unit] = await tx.select().from(pair).where(and(eq(pair.environment, environment), eq(pair.organizationId, identity.vm.organizationId),
      or(eq(pair.agentVmId, identity.vmId), eq(pair.firewallVmId, identity.vmId)))).for("update");
    if (!unit || !["claimed", "active"].includes(unit.state)) return false;
    const machines = await tx.select().from(vm).where(eq(vm.organizationId, unit.organizationId!));
    const own = machines.find((v) => v.id === identity.vmId);
    const partner = machines.find((v) => v.id === (identity.vmId === unit.agentVmId ? unit.firewallVmId : unit.agentVmId));
    if (!own || own.vmPublicKey !== identity.vm.vmPublicKey || !["initializing", "running"].includes(own.status) || own.diskState !== "unlocked" || !own.diskTangThumbprint || !own.diskRecoveryBlob ||
      !partner?.diskTangThumbprint || !report.data.bindings.some((b) => b.url === `http://${partner.privateIp}:3920` && b.thp === partner.diskTangThumbprint)) return false;
    const [member] = await tx.select().from(box).where(and(eq(box.pairId, unit.id), eq(box.serverId, own.hetznerServerId!)));
    if (!member?.consumedAt) return false;
    await tx.insert(event).values({ id: `pool-complete:${member.id}`, environment, pairId: unit.id,
      organizationId: unit.organizationId, size: unit.size, location: unit.location, kind: "box_ready", code: member.id }).onConflictDoNothing();
    return true;
  });
  return Response.json({ ok: accepted }, { status: accepted ? 200 : 409 });
}
