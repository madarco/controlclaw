import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vmConfig } from "@/lib/db/schema/vm";
import { readOrgBundle } from "./org-templates.server";
import { isOrgTemplateId } from "./system-templates";
import { applyingState, pendingPreviewRequest } from "./template-apply.server";

/**
 * Handing one of the organization's own templates to an agent (docs/features/agent-templates.md).
 *
 * An agent is given the files of a template only when that template is its own, or one an owner or
 * admin asked it to preview or confirmed for it, and only the files that were kept with the agent
 * when that was done (same hash). So an agent cannot read the organization's other templates, and a
 * template deleted or replaced since is not handed out. The files are checked again here, by the
 * same rules as when they were saved; the agent checks them once more and compares the hash.
 */
export async function bundleForAgent(vmRow: { id: string; organizationId: string; role: string }, templateId: string, now = new Date()): Promise<{ hash: string; files: Array<{ path: string; executable: boolean; content: string }> } | null> {
  if (vmRow.role !== "openclaw" || !isOrgTemplateId(templateId)) return null;
  const [config] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, vmRow.id)).limit(1);
  const metadata = config?.metadata;
  if (!metadata) return null;
  const applying = applyingState(metadata, now);
  const wanted = [metadata.templateApply ? metadata.template : null, pendingPreviewRequest(metadata, now, true)?.template, applying?.state === "live" ? applying.apply.template : null];
  const kept = metadata.templateSnapshots?.[templateId];
  if (!wanted.includes(templateId) || !kept) return null;
  const bundle = await readOrgBundle(vmRow.organizationId, templateId);
  if (!bundle || bundle.hash !== kept.hash) return null;
  return { hash: bundle.hash, files: bundle.files.map((f) => ({ path: f.path, executable: f.executable, content: f.content })) };
}
