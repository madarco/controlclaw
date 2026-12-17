import { db } from "@/lib/db";
import { egressRule } from "@/lib/db/schema/mitm";
import { firewallAiSettings } from "@/app/(mitm)/lib/egress-ai.server";
import { and, asc, eq } from "drizzle-orm";
import { authenticateVm } from "@/app/(vm)/lib/vm-auth";
import { loadManagedEgressRules, managedRuleForFirewall } from "@/app/(mitm)/lib/managed-egress.server";
import { autoApproveForFirewall, markAutoApproveSeeded } from "@/app/(mitm)/lib/auto-approve.server";

/**
 * Plaintext egress policy the box's proxy pulls (docs/mitm/plans/part4-...). Rules are policy,
 * not user secrets, so they are operator-readable (the dashboard manages them).
 *
 * The mitm-agent (the only consumer) pulls with the MITM box JWT, but the proxy it feeds
 * serves the whole org's OpenClaw box(es). So return ALL of the org's enabled rules —
 * org-wide AND VM-scoped — shaped as the mitmproxy addon consumes them; `vm_id` is included
 * so the proxy can scope a rule to a specific box. (Filtering by the caller's vmId here would
 * drop every VM-scoped rule, since the caller is the mitm box — they'd never be enforced.)
 *
 * v1 LIMITATION: the mitmproxy addon is single-tenant (one org per box, source-IP identity)
 * and does NOT yet read `vm_id`, so a VM-scoped rule applies to all of the org's traffic
 * through the shared proxy. For one-OpenClaw-box-per-org that equals the intended box.
 * Honoring `vm_id` per-request needs the per-tenant identity work (mTLS client cert, P8);
 * `vm_id` is emitted now so that lands without an API change. See docs/mitm/mitm-backlog.md.
 */
async function handle(request: Request) {
  let organizationId: string;
  let split: boolean;
  let keeps: boolean;
  let firewall: boolean;
  try {
    const { vm } = await authenticateVm(request);
    organizationId = vm.organizationId;
    keeps = vm.updateState?.autoApprove === true;
    // Only the firewall gets the Auto approve rules: an agent box never sees the org's list.
    firewall = vm.role === "mitm";
    // The firewall runs AI Log Review apart from the per-request AI (docs/plans/ai-log-review-split.md).
    split = vm.access?.aiLogReview === true;
  } catch {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const [rows, managed] = await Promise.all([
    db
      .select()
      .from(egressRule)
      .where(and(eq(egressRule.organizationId, organizationId), eq(egressRule.enabled, true)))
      .orderBy(asc(egressRule.priority), asc(egressRule.createdAt)),
    // The rules for the providers and channels set up (`managed-egress.server.ts`), first: they keep
    // working when the organization blocks every other site. `managed` goes on their records.
    loadManagedEgressRules(organizationId),
  ]);

  const rules = [...managed.map(managedRuleForFirewall), ...rows.map((r) => ({
    // The firewall puts it on the records this rule decided, so the console counts by id, not by a
    // name that changes on edit (docs/plans/rule-metrics.md).
    id: r.id,
    name: r.name,
    match_domain: r.matchDomain,
    ...(r.matchPath ? { match_path: r.matchPath } : {}),
    ...(r.matchMethod ? { match_method: r.matchMethod } : {}),
    ...(r.matchPort != null ? { match_port: r.matchPort } : {}),
    ...(r.vmId ? { vm_id: r.vmId } : {}),
    effect: r.effect,
    // Only when it is set: the proxy reads an absent `exit` as this box's own address, which is
    // what every rule written before the feature existed means.
    ...(r.exit === "residential" ? { exit: "residential" } : {}),
    // Where this rule's residential traffic should come out, overriding the org default the
    // firewall holds in its own store. Sent only on a residential rule, and only when set, so an
    // absent field keeps meaning "whatever the organisation chose".
    ...(r.exit === "residential" && r.exitCountry ? { exit_country: r.exitCountry } : {}),
    priority: r.priority,
    // Inline AI review: on an Allow rule the model may block or hold, with the rule's note for the
    // AI if there is one; on an Ask rule with a policy it may approve. Nothing is sent for an Ask
    // rule without a policy.
    ...(r.aiReview && r.effect === "allow" ? { ai_review: true, ...(r.aiPolicy ? { ai_policy: r.aiPolicy } : {}) } : {}),
    ...(r.aiReview && r.effect === "require_permission" && r.aiPolicy ? { ai_review: true, ai_policy: r.aiPolicy } : {}),
  }))];

  return Response.json({
    rules,
    ai: await firewallAiSettings(organizationId, { split, firewall }),
    // The firewall keeps and checks the Auto approve rules. A firewall whose store was never seeded
    // says so (`?auto_approve=unseeded`, also one rebuilt after its store was lost) and gets the
    // console's copy as its seed; one from before the feature says nothing and gets it until its
    // beat says it keeps them (docs/features/security-rules.md).
    ...(firewall ? { auto_approve: await autoApproveFor(organizationId, request, keeps) } : {}),
  });
}

async function autoApproveFor(organizationId: string, request: Request, keeps: boolean) {
  const said = new URL(request.url).searchParams.get("auto_approve");
  const seed = said === null ? !keeps : said === "unseeded";
  // A firewall that asked for the seed takes it now: from here on the console changes the rules
  // through it, at once, not from its next beat. One that does not say (older) is never marked.
  if (said === "unseeded") await markAutoApproveSeeded(organizationId);
  return autoApproveForFirewall(organizationId, { seed });
}

export async function GET(request: Request) {
  return handle(request);
}

export async function POST(request: Request) {
  return handle(request);
}
