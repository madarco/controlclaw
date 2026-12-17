import { authenticateVm } from "@/app/(vm)/lib/vm-auth";
import { finishVmReady } from "@/app/(vm)/lib/vm-ready.server";
import { poolReadyGate } from "@/app/(vm)/lib/ready-pool-claim";
import { recordVmSoftware } from "@/app/(vm)/lib/software.server";

export async function POST(request: Request) {
  let identity: Awaited<ReturnType<typeof authenticateVm>>;
  try { identity = await authenticateVm(request); }
  catch { return Response.json({ error: "Unauthorized" }, { status: 401 }); }
  const body: unknown = await request.json().catch(() => null);
  const gate = await poolReadyGate(identity.vm);
  if (gate === 202) {
    const software = (body as { software?: unknown } | null)?.software;
    if (software !== undefined) await recordVmSoftware(identity.vm, software);
  }
  if (gate !== 200) return Response.json({ pending: true }, { status: gate });
  return finishVmReady(identity.vm, body);
}
