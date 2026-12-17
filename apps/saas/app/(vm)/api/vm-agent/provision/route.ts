import { z } from "zod";
import { db } from "@/lib/db";
import { vm, type VmProvisionReport } from "@/lib/db/schema/vm";
import { and, eq } from "drizzle-orm";
import { hashBootstrapToken, timingSafeEqualHex } from "@/app/(vm)/lib/crypto";
import { emit } from "@/lib/events";

/**
 * Provisioning progress from cloud-init (`cc-provision-report` on the box, see
 * `buildCloudInit`). Authenticated by the box's provision token: a second short-lived secret
 * baked into cloud-init next to the bootstrap token, never consumed, valid until it expires. It
 * can only write this one column, so a leak buys an attacker the ability to post fake progress.
 *
 * `failed` also marks a box still bootstrapping as `error`, so the console can say what
 * happened (and offer a rebuild) instead of showing "initializing" forever.
 */
const bodySchema = z.object({
  vm_id: z.string().min(1).max(64),
  stage: z.enum(["started", "running", "finished"]),
  rc: z.number().int().nullable().optional(),
  task: z.string().max(200).nullable().optional(),
  tail: z.array(z.string().max(300)).max(40).optional(),
});

export async function POST(request: Request) {
  const authHeader = request.headers.get("authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return Response.json({ error: "Missing provision token" }, { status: 401 });
  }
  const token = authHeader.slice(7).trim();

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    return Response.json({ error: "Invalid body", details: parsed.error.flatten() }, { status: 400 });
  }
  const body = parsed.data;

  const vmRow = await db.query.vm.findFirst({ where: eq(vm.id, body.vm_id) });
  const expired = !vmRow?.provisionTokenExpiresAt || vmRow.provisionTokenExpiresAt.getTime() < Date.now();
  if (
    !vmRow?.provisionTokenHash ||
    expired ||
    !timingSafeEqualHex(hashBootstrapToken(token), vmRow.provisionTokenHash)
  ) {
    // A bad token looks the same as a bad id.
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const ok = body.stage !== "finished" || body.rc === 0;
  const report: VmProvisionReport = {
    stage: body.stage === "finished" ? (ok ? "done" : "failed") : body.stage,
    at: new Date().toISOString(),
    ...(body.task ? { task: body.task } : {}),
    ...(typeof body.rc === "number" ? { rc: body.rc } : {}),
    // Keep the tail only where it is useful: the failure. Progress reports carry the task.
    ...(!ok && body.tail?.length ? { tail: body.tail } : {}),
  };

  const bootstrapping = vmRow.status === "creating" || vmRow.status === "initializing";
  const failedNow = report.stage === "failed" && bootstrapping;
  const updated = await db
    .update(vm)
    .set({
      provision: report,
      ...(failedNow
        ? {
            status: "error",
            errorMessage: `provisioning failed${report.task ? ` at "${report.task}"` : ""} (exit ${body.rc})`,
          }
        : {}),
    })
    .where(and(eq(vm.id, vmRow.id), eq(vm.provisionTokenHash, vmRow.provisionTokenHash))).returning({ id: vm.id });
  if (!updated.length) return Response.json({ error: "Unauthorized" }, { status: 401 });

  if (failedNow) {
    await emit({
      type: "vm.provision_failed",
      organizationId: vmRow.organizationId,
      payload: { vmId: vmRow.id, name: vmRow.name, role: vmRow.role, task: report.task ?? null, rc: body.rc ?? null },
    });
  }
  return Response.json({ ok: true });
}
