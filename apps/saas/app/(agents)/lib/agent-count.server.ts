import "server-only";
import { and, count, eq, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";

/** The organization's agents, as billing and the agent quota count them (not the ones being deleted). */
export async function agentCountFor(organizationId: string): Promise<number> {
  const [row] = await db
    .select({ c: count() })
    .from(vm)
    .where(and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")));
  return Number(row?.c ?? 0);
}
