import { db } from "@/lib/db";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { and, eq } from "drizzle-orm";
import { authenticateVm } from "@/app/(vm)/lib/vm-auth";
import { vmAgentConfigResponseSchema } from "@/app/(vm)/rpc/vm.schema";

async function handle(request: Request) {
  let vmId: string;
  let organizationId: string;
  try {
    const result = await authenticateVm(request);
    vmId = result.vmId;
    organizationId = result.vm.organizationId;
  } catch {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const config = await db.query.vmConfig.findFirst({
    where: eq(vmConfig.vmId, vmId),
  });

  if (!config) {
    return Response.json({ error: "VM config not found" }, { status: 404 });
  }

  // CA handoff: surface the org's mitm box CA + private IP so an OpenClaw box can trust the
  // proxy and route egress to it (resolved live so it survives the async provisioning order).
  const mitmBox = await db.query.vm.findFirst({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm")),
    columns: { mitmCaCert: true, mitmCaSig: true, privateIp: true, vmPublicKey: true },
  });

  const body = vmAgentConfigResponseSchema.parse({
    vmId,
    tailscale: {
      enabled: config.tailscaleEnabled,
      authKey: config.tailscaleAuthKey,
    },
    mitm:
      mitmBox && (mitmBox.mitmCaCert || mitmBox.privateIp)
        ? {
            caCert: mitmBox.mitmCaCert,
            caSig: mitmBox.mitmCaSig,
            pubKey: mitmBox.vmPublicKey,
            privateIp: mitmBox.privateIp,
          }
        : null,
  });

  return Response.json(body);
}

export async function GET(request: Request) {
  return handle(request);
}

export async function POST(request: Request) {
  return handle(request);
}
