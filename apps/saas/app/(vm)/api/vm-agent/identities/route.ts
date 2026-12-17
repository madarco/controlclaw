import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import { splitHostPort } from "@/app/(vm)/lib/adopted";
import { authenticateVm } from "@/app/(vm)/lib/vm-auth";
import { agentHostname, handleHostname } from "@/app/(agents)/lib/agent-domain";

/**
 * Per-VM identity map for the proxy (P8.1). The mitm box's egress is shared by the org's OpenClaw
 * boxes; redsocks connects to it from each box's private NIC IP, so the proxy can attribute a
 * connection to a specific VM by source IP. This returns the org's `{ private_ip → vm_id }` so the
 * proxy can honor `egress_rule.vm_id` + vm-scoped credentials and attribute logs per VM.
 *
 * Non-secret routing metadata (like egress-rules) — but still role-gated to the mitm box, since only
 * it needs the map and there's no reason to expose the org's topology to an OpenClaw box.
 */
export async function GET(request: Request) {
  let vmRecord;
  try {
    ({ vm: vmRecord } = await authenticateVm(request));
  } catch {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (vmRecord.role !== "mitm") {
    return Response.json({ error: "only a mitm box may read identities" }, { status: 403 });
  }

  const rows = await db
    .select({ vmId: vm.id, privateIp: vm.privateIp, name: vm.name, domainSuffix: vm.domainSuffix, transportName: vm.transportName, status: vm.status, role: vm.role, provider: vm.provider, agentAddr: vm.agentAddr })
    .from(vm)
    .where(
      and(
        eq(vm.organizationId, vmRecord.organizationId),
        // Agents, and the organization's brain: its traffic goes through the same proxy and needs a
        // vm_id for its model key and rules (docs/plans/gbrain.md §6). `role` tells the firewall
        // which is which; it does agent things (channels, recovery, the kill reconcile) to agents only.
        inArray(vm.role, ["openclaw", "gbrain"]),
        // An adopted agent may have its pairing address alone (byoc.md §3).
        or(isNotNull(vm.privateIp), and(eq(vm.provider, "adopted"), isNotNull(vm.agentAddr))),
      ),
    );

  // `name` / `hostname` let the firewall reach an agent box for channel pushes (over HTTPS via
  // the proxy box, signed with the firewall's own key).
  // An adopted agent is listed when its firewall gave it an address: by its pairing address alone
  // when it has no private one (byoc.md §3). Others need their private address, as before.
  const identities = rows
    .filter((r) => r.privateIp || (r.provider === "adopted" && r.agentAddr && splitHostPort(r.agentAddr)))
    .map((r) =>
      // An adopted agent has no public name: the firewall calls its vm-agent at `agent_addr` over
      // plain HTTP on the pairing's network, with tokens bound to that address (byoc.md §3).
      r.provider === "adopted"
        ? { vm_id: r.vmId, private_ip: r.privateIp ?? splitHostPort(r.agentAddr ?? "")?.host ?? null, name: r.name, hostname: (r.agentAddr ? splitHostPort(r.agentAddr)?.host : null) ?? r.privateIp, access_hostname: null, status: r.status, role: r.role, ...(r.agentAddr ? { agent_addr: r.agentAddr } : {}) }
        : {
            vm_id: r.vmId, private_ip: r.privateIp, name: r.name, hostname: agentHostname(r), access_hostname: handleHostname(r), status: r.status, role: r.role,
            // An agent in Docker whose name does not lead to it from the firewall (`.localhost` is the
            // firewall itself, `.internal` is in no DNS): the firewall dials its own address on the
            // agents network, by its name for TLS. A public name (sslip.io, a domain) keeps going
            // through the front proxy, as an agent made by an older role lets 443 in from it only.
            ...(r.provider === "docker" && r.privateIp && dialsPrivately(r.domainSuffix) ? { dial_ip: r.privateIp } : {}),
          },
    );
  return Response.json({ identities });
}

/** Names under `.localhost` or `.internal`: the firewall cannot reach the agent by them. */
function dialsPrivately(domainSuffix: string | null): boolean {
  const s = (domainSuffix ?? "").toLowerCase();
  return s === "localhost" || s === "internal" || s.endsWith(".localhost") || s.endsWith(".internal");
}
