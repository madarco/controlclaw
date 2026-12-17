import { db } from "@/lib/db";
import { mitmStore } from "@/lib/db/schema/mitm";
import { eq } from "drizzle-orm";
import { authenticateVm } from "@/app/(vm)/lib/vm-auth";

/**
 * Opaque two-payload store (docs/mitm/plans/part4-controlplane-store-rules.md).
 *
 * The box reads/writes its encrypted credential blob here. ControlClaw stores
 * ciphertext ONLY — it never sees plaintext, keys, or the master password. POST enforces
 * a strictly-incrementing version (rollback protection), the same contract as the local
 * store in rust/crates/cc-crypto/src/secret_store.rs.
 */

/**
 * Resolve the requesting box. Only a `role=mitm` box may touch the store: it holds the
 * box key and is the sole legitimate reader/writer of the encrypted blob. A compromised
 * OpenClaw box must not be able to exfiltrate ciphertext (GET) or overwrite it (POST).
 */
async function mitmOrgFromRequest(request: Request): Promise<{ organizationId: string } | { error: string; status: number }> {
  let vm;
  try {
    ({ vm } = await authenticateVm(request));
  } catch {
    return { error: "Unauthorized", status: 401 };
  }
  if (vm.role !== "mitm") return { error: "only a mitm box may access the store", status: 403 };
  return { organizationId: vm.organizationId };
}

export async function GET(request: Request) {
  const auth = await mitmOrgFromRequest(request);
  if ("error" in auth) return Response.json({ error: auth.error }, { status: auth.status });
  const { organizationId } = auth;

  const row = await db.query.mitmStore.findFirst({
    where: eq(mitmStore.organizationId, organizationId),
  });
  if (!row) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json(row.record);
}

export async function POST(request: Request) {
  const auth = await mitmOrgFromRequest(request);
  if ("error" in auth) return Response.json({ error: auth.error }, { status: auth.status });
  const { organizationId } = auth;

  let record: unknown;
  try {
    record = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const version = (record as { version?: unknown })?.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    return Response.json({ error: "record.version must be a positive integer" }, { status: 400 });
  }

  const current = await db.query.mitmStore.findFirst({
    where: eq(mitmStore.organizationId, organizationId),
    columns: { version: true },
  });
  const expected = (current?.version ?? 0) + 1;
  if (version !== expected) {
    // Rollback / replay protection. 409 so the box can refetch and retry.
    return Response.json(
      { error: `version must increment: expected ${expected}, got ${version}` },
      { status: 409 },
    );
  }

  await db
    .insert(mitmStore)
    .values({ organizationId, version, record })
    .onConflictDoUpdate({
      target: mitmStore.organizationId,
      set: { version, record, updatedAt: new Date() },
    });

  return Response.json({ ok: true, version });
}
