import { readyPoolBox } from "@/lib/db/schema/ready-pool";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { and, eq } from "drizzle-orm";
import { hashBootstrapToken, timingSafeEqualHex } from "@/app/(vm)/lib/crypto";

/**
 * TOFU public-key registration (security-design.md → "don't store box private keys on the
 * control layer"). A SECURED box generates its Ed25519 keypair ON THE BOX and registers only
 * its PUBLIC key here, authenticated by a one-time bootstrap token shipped via cloud-init.
 *
 * The private key never exists in the DB or cloud-init, so a later control-plane/DB compromise
 * cannot impersonate the box (nor forge a CA signed by a mitm box's key). The bootstrap token is
 * single-use (consumed on success) and short-lived; only its hash is stored.
 *
 * Write-once: once `vmPublicKey` is set, re-registration with the SAME key is a no-op (idempotent
 * retry) and a DIFFERENT key is refused (409) — a registered identity is never silently swapped.
 */
export async function POST(request: Request) {
  const authHeader = request.headers.get("authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return Response.json({ error: "Missing bootstrap token" }, { status: 401 });
  }
  const token = authHeader.slice(7).trim();

  let body: { vm_id?: string; public_key?: string };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const vmId = body.vm_id;
  const publicKey = body.public_key;
  if (!vmId || !publicKey || !publicKey.includes("BEGIN PUBLIC KEY")) {
    return Response.json({ error: "vm_id and public_key (SPKI PEM) required" }, { status: 400 });
  }

  const vmRow = await db.query.vm.findFirst({ where: eq(vm.id, vmId) });
  if (!vmRow) {
    // Don't reveal whether the id exists; a bad token looks the same as a bad id.
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Already registered: idempotent on the same key, refuse a different one (no silent swap).
  if (vmRow.vmPublicKey) {
    if (vmRow.vmPublicKey.trim() === publicKey.trim()) {
      return Response.json({ ok: true, alreadyRegistered: true });
    }
    return Response.json({ error: "already registered" }, { status: 409 });
  }

  // Verify the one-time bootstrap token (hash match + not expired).
  const expired =
    !vmRow.bootstrapTokenExpiresAt || vmRow.bootstrapTokenExpiresAt.getTime() < Date.now();
  if (!vmRow.bootstrapTokenHash || expired || !timingSafeEqualHex(hashBootstrapToken(token), vmRow.bootstrapTokenHash)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const pooled = await db.query.readyPoolBox.findFirst({ where: and(eq(readyPoolBox.id, vmId), eq(readyPoolBox.serverId, vmRow.hetznerServerId ?? -1)) });
  if (pooled?.publicFacts && pooled.publicFacts.vmPublicKey.trim() !== publicKey.trim()) {
    return Response.json({ error: "Public key does not match prepared box" }, { status: 409 });
  }

  // Consume the token and persist the public key. The CAS on bootstrapTokenHash makes this
  // safe under concurrent retries: only the first request to match the token wins.
  const consumed = await db
    .update(vm)
    .set({ vmPublicKey: publicKey, bootstrapTokenHash: null, bootstrapTokenExpiresAt: null })
    .where(and(eq(vm.id, vmId), eq(vm.bootstrapTokenHash, vmRow.bootstrapTokenHash)))
    .returning({ id: vm.id });
  if (consumed.length === 0) {
    // Lost the race (token already consumed). Re-read and treat a matching key as success.
    const fresh = await db.query.vm.findFirst({ where: eq(vm.id, vmId) });
    if (fresh?.vmPublicKey?.trim() === publicKey.trim()) {
      return Response.json({ ok: true, alreadyRegistered: true });
    }
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  return Response.json({ ok: true });
}
