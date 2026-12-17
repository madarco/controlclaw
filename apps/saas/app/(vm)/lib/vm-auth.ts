import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { eq } from "drizzle-orm";
import jwt from "jsonwebtoken";
import { verifyJwt } from "./crypto";

type VmJwtPayload = { vmId: string } & Record<string, unknown>;

/**
 * A firewall the console did not create, that no owner or admin has confirmed yet (This is my
 * machine, docs/plans/byoc.md §2). It gets nothing of the organization's: every box route refuses
 * it, except the heartbeat, which records that it is there and what it says about itself.
 */
export class UnconfirmedFirewall extends Error {
  constructor() {
    super("This firewall is waiting for an owner to confirm it.");
  }
}

export function isUnconfirmedFirewall(row: { provider: string; role: string; adoption?: { confirmedAt?: string } | null }): boolean {
  return row.provider === "adopted" && row.role === "mitm" && !row.adoption?.confirmedAt;
}

/**
 * Authenticates a VM request by verifying the JWT in the Authorization header.
 * The VM signs the JWT with its private key; we verify with the stored public key.
 *
 * An adopted firewall that is not confirmed yet is refused (`UnconfirmedFirewall`), so every route
 * gets the gate by authenticating. Only the heartbeat passes `allowUnconfirmed`.
 */
export async function authenticateVm(request: Request, opts: { allowUnconfirmed?: boolean } = {}) {
  const authHeader = request.headers.get("authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    throw new Error("Missing or invalid Authorization header");
  }

  const token = authHeader.slice(7);

  // Decode without verification to extract vmId
  const decoded = jwt.decode(token) as VmJwtPayload | null;
  if (!decoded?.vmId) {
    throw new Error("Invalid token: missing vmId");
  }

  // Look up the VM's public key
  const vmRecord = await db.query.vm.findFirst({
    where: eq(vm.id, decoded.vmId),
  });

  if (!vmRecord?.vmPublicKey) {
    throw new Error("VM not found or missing public key");
  }

  // Verify signature with the VM's public key
  const verified = await verifyJwt<VmJwtPayload>(token, vmRecord.vmPublicKey);
  if (!opts.allowUnconfirmed && isUnconfirmedFirewall(vmRecord)) throw new UnconfirmedFirewall();

  return { vmId: verified.vmId, vm: vmRecord };
}
