import { authenticateVm } from "@/app/(vm)/lib/vm-auth";
import { webhookSyncPayload } from "@/app/(webhooks)/lib/webhooks.server";

/**
 * The control plane's half of a webhook registration (docs/plans/webhooks.md §5.2).
 *
 * **Mitm-box only, and deliberately thin.** It carries the set of live ids, `enabled`, the display
 * name and the limits. It does not carry a target, it does not carry a check, and it does not
 * carry a secret, because a consent code is a firewall primitive: anything here could be changed
 * by an UPDATE on our database, and a change nobody was asked to confirm is exactly what this
 * feature exists to make impossible.
 *
 * The firewall enforces the same rule on its side (`applySync` in
 * `rust/bins/mitm-agent/src/core/webhooks.rs`), so a field added to the table later cannot quietly
 * start travelling. This route sending only four fields is the second half of that, not the whole
 * of it.
 *
 * An id the firewall does not hold is ignored rather than created; an id missing from this
 * response is dropped, which is how a revoke works without a command and without a channel.
 */
export async function GET(request: Request) {
  let organizationId: string;
  let role: string;
  try {
    const { vm } = await authenticateVm(request);
    organizationId = vm.organizationId;
    role = vm.role;
  } catch {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Only the firewall pulls this. An agent box asking for it would be asking which inbound paths
  // exist into its own organization, which is not its business.
  if (role !== "mitm") {
    return Response.json({ error: "Not found" }, { status: 404 });
  }

  return Response.json({ hooks: await webhookSyncPayload(organizationId) });
}
