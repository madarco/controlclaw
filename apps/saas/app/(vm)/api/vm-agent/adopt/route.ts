import { adoptFirewall } from "@/app/(vm)/lib/adopt.server";
import { clientIp, clientIpTrusted } from "@/lib/client-ip";
import { byocEnabled } from "@/lib/byoc";

/**
 * A firewall the console did not create asks to be adopted (docs/plans/byoc.md §2,
 * control-plane-contract.md "POST /api/vm-agent/adopt"). The one VM route with no box token: the
 * proof is an HMAC under a one-time code an owner or admin made, and the code never crosses the
 * network. The answer carries the firewall's id and the console's key, MAC'd under the same code.
 */
export async function POST(request: Request) {
  // Off unless this console adopts machines (`BYOC_ENABLED`, `lib/byoc.ts`): as if it were not here.
  if (!byocEnabled()) return Response.json({ error: "Not found" }, { status: 404 });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  try {
    const answer = await adoptFirewall(body, clientIp(request.headers), new Date(), { ipTrusted: clientIpTrusted(request.headers) });
    return Response.json(answer.body, { status: answer.status });
  } catch (error) {
    console.error("[vm-agent/adopt] failed", { error });
    return Response.json({ error: "Could not adopt this firewall. Try again." }, { status: 500 });
  }
}
