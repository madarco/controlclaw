import { authenticateVm } from "@/app/(vm)/lib/vm-auth";
import { firewallHeartbeatSchema } from "@/app/(mitm)/lib/firewall.schema";
import { recordFirewallHeartbeat } from "@/app/(mitm)/lib/firewall.rpc";

/**
 * Firewall control channel, box side. The control plane cannot reach a mitm box (no public
 * port, no DNS name), so the box heartbeats here every few seconds and picks up the one command
 * the console may have queued for its proxy service. See docs/infrastructure.md §8.
 *
 * Body: `{ proxy, agent_version?, uptime_s?, result? }` where `result` settles the command the
 * box ran since its last beat. Response: `{ command: { id, action } | null }`. A command is
 * handed out exactly once.
 */
export async function POST(request: Request) {
  let vmRecord;
  try {
    // The one route an adopted firewall nobody confirmed yet may call: its beat records that it is
    // there and what it says about itself, and hands it nothing (`recordFirewallHeartbeat`).
    ({ vm: vmRecord } = await authenticateVm(request, { allowUnconfirmed: true }));
  } catch {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (vmRecord.role !== "mitm") {
    return Response.json({ error: "only a mitm box may report firewall state" }, { status: 403 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = firewallHeartbeatSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: "Invalid body", details: parsed.error.flatten() }, { status: 400 });
  }

  try {
    const response = await recordFirewallHeartbeat(vmRecord, parsed.data);
    return Response.json(response);
  } catch (error) {
    console.error("[vm-agent/firewall] heartbeat failed", { vmId: vmRecord.id, error });
    return Response.json({ error: "Failed to record heartbeat" }, { status: 500 });
  }
}
