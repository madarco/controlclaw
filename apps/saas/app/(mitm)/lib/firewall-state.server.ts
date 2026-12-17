import "server-only";
import { and, eq, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import type { FirewallState } from "./firewall-state.schema";

/** One query over the org's VM rows; see `firewall-state.schema.ts` for the states. */
export async function getOrgFirewallState(organizationId: string): Promise<FirewallState> {
  const rows = await db
    .select({ role: vm.role, status: vm.status })
    .from(vm)
    .where(and(eq(vm.organizationId, organizationId), ne(vm.status, "deleting")));
  const mitm = rows.filter((r) => r.role === "mitm");
  if (mitm.some((r) => r.status === "running")) return "active";
  if (mitm.length > 0) return "starting";
  return rows.some((r) => r.role === "openclaw") ? "inactive" : "none";
}
