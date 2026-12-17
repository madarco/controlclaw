import { and, asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { securityRule } from "@/lib/db/schema/permissions";
import { matchAutoApprove } from "@controlclaw/console-ui/lib/auto-approve";
import type { RuleEffect } from "./security.schema";

export { deriveCondFromMatchers } from "@controlclaw/console-ui/lib/auto-approve";

export type EvaluateResult = {
  effect: RuleEffect;
  matchedRule: { id: string; name: string } | null;
};

/**
 * The Auto approve rules the console kept, for an organization whose firewall does not keep them yet
 * (`firewallKeepsAutoApprove`). The check is the firewall's (`matchAutoApprove`, which runs the same
 * cases as `cc-contracts/src/auto_approve.rs`), so a firewall that updates answers as this did.
 */
export async function evaluateRules(args: {
  organizationId: string;
  kind: string;
  title: string;
  vmId: string | null;
}): Promise<EvaluateResult> {
  const rows = await db
    .select()
    .from(securityRule)
    .where(and(eq(securityRule.organizationId, args.organizationId), eq(securityRule.enabled, true), eq(securityRule.locked, false)))
    .orderBy(asc(securityRule.priority), asc(securityRule.createdAt));
  return matchAutoApprove(rows, { kind: args.kind, title: args.title, vmId: args.vmId });
}
