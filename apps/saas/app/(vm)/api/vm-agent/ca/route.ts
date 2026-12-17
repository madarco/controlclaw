import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { and, eq } from "drizzle-orm";
import { authenticateVm } from "@/app/(vm)/lib/vm-auth";

/**
 * CA handoff (docs/mitm/plans/part-ca-handoff.md). The mitm box publishes its PUBLIC CA cert here
 * (the private key never leaves the box); the org's OpenClaw boxes read it to trust the proxy.
 *
 * The cert is published WITH a detached Ed25519 signature produced by the mitm box's on-box vm
 * private key. ControlClaw stores both but cannot forge the signature (it never holds that key);
 * OpenClaw boxes verify it against the pinned mitm public key before trusting the CA, so a
 * control-plane/DB compromise cannot substitute a malicious CA (security-design.md).
 */

// POST { ca_cert, ca_sig } — only a role=mitm box may publish; stored on its own vm row.
export async function POST(request: Request) {
  let vmRecord;
  try {
    ({ vm: vmRecord } = await authenticateVm(request));
  } catch {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (vmRecord.role !== "mitm") {
    return Response.json({ error: "only a mitm box may publish a CA" }, { status: 403 });
  }
  let body: { ca_cert?: string; ca_sig?: string; doctor_ssh_pub?: unknown; doctor_ssh_sig?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (!body.ca_cert || !body.ca_cert.includes("BEGIN CERTIFICATE")) {
    return Response.json({ error: "ca_cert (PEM) required" }, { status: 400 });
  }
  // ControlClaw stores the signature opaquely; it does NOT (and cannot meaningfully) verify it —
  // verification happens on the OpenClaw box against the pinned key. We just require it's present.
  if (!body.ca_sig) {
    return Response.json({ error: "ca_sig (base64) required" }, { status: 400 });
  }
  const doctorKey = typeof body.doctor_ssh_pub === "string" && /^ssh-ed25519 [A-Za-z0-9+/=]{68}(?: [^\r\n]{0,100})?$/.test(body.doctor_ssh_pub) && typeof body.doctor_ssh_sig === "string" && /^[A-Za-z0-9+/=]{88}$/.test(body.doctor_ssh_sig)
    ? { pub: body.doctor_ssh_pub, sig: body.doctor_ssh_sig } : undefined;
  await db
    .update(vm)
    .set({ mitmCaCert: body.ca_cert, mitmCaSig: body.ca_sig, ...(doctorKey ? { doctorSshKey: doctorKey } : {}) })
    .where(eq(vm.id, vmRecord.id));
  return Response.json({ ok: true });
}

// GET — return the org's mitm CA cert + signature + public key (for an OpenClaw box to install).
export async function GET(request: Request) {
  let vmRecord;
  try {
    ({ vm: vmRecord } = await authenticateVm(request));
  } catch {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const mitmBox = await db.query.vm.findFirst({
    where: and(eq(vm.organizationId, vmRecord.organizationId), eq(vm.role, "mitm")),
    columns: { mitmCaCert: true, mitmCaSig: true, privateIp: true, vmPublicKey: true, doctorSshKey: true },
  });
  return Response.json({
    caCert: mitmBox?.mitmCaCert ?? null,
    caSig: mitmBox?.mitmCaSig ?? null,
    pubKey: mitmBox?.vmPublicKey ?? null,
    privateIp: mitmBox?.privateIp ?? null,
    doctor_ssh_pub: mitmBox?.doctorSshKey?.pub ?? null,
    doctor_ssh_sig: mitmBox?.doctorSshKey?.sig ?? null,
  });
}
