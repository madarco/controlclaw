import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { agentTailscale } from "@/lib/db/schema/tailscale";
import { isSelfHosted } from "@/lib/runtime-env";
import { consoleTailnetOrigin } from "@/lib/console-browser";
import { requestOnConsoleMachine } from "@/lib/console-browser.server";

/**
 * The tailnet names at which boxes' pages are served (Remote access with Tailscale, a self-hosted
 * console; docs/features/tailscale.md), by box id, for `agentPagesOrigin(box, { tailnet })`. Only a
 * box that is on the tailnet and said Tailscale Serve answers for its pages. For links a person
 * opens; never for an address something outside the tailnet calls (a webhook). Only names under the
 * console's own tailnet, and none for a request on the console's own machine (`localhost`). Empty in
 * the cloud, which is never self-hosted.
 */
export async function tailnetPagesNames(organizationId: string, vmIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const ids = vmIds.filter(Boolean);
  if (!isSelfHosted() || ids.length === 0) return out;
  // Only names under the console's own tailnet: a box reports its own name, and the console never
  // sends a person to a name on another tailnet. No Remote access on: no names.
  const consoleHost = consoleTailnetOrigin() ? new URL(consoleTailnetOrigin()!).hostname : null;
  const suffix = consoleHost ? consoleHost.slice(consoleHost.indexOf(".")) : null;
  if (!suffix || suffix === ".ts.net") return out;
  // A browser on the console's own machine keeps its `.localhost` links (it may not be on the tailnet).
  if (await requestOnConsoleMachine()) return out;
  const rows = await db
    .select({ vmId: agentTailscale.vmId, name: agentTailscale.tailnetName })
    .from(agentTailscale)
    .where(and(eq(agentTailscale.organizationId, organizationId), inArray(agentTailscale.vmId, ids), eq(agentTailscale.state, "joined"), eq(agentTailscale.serve, true)));
  for (const r of rows) {
    const name = r.name?.toLowerCase().replace(/\.$/, "");
    if (name && name.endsWith(suffix) && name.length > suffix.length) out.set(r.vmId, name);
  }
  return out;
}
