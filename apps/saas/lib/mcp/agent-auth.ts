import "server-only";
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import jwt from "jsonwebtoken";
import { db } from "@/lib/db";
import { organization } from "@/lib/db/schema/auth";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { importSPKI, jwtVerify } from "jose";
import { effectiveAgentMcp } from "@/app/(mcp)/lib/agent-mcp.schema";

/**
 * Who an agent MCP call is from (docs/plans/controlplane-mcp.md §5). The agent box holds nothing:
 * its firewall's gate maps the caller's private address to an agent and signs a 30-second token
 * with the firewall's own key, carrying the agent's id and the sha256 of the body it forwards. We
 * check that token against the firewall's registered public key, the body against the hash, and
 * that the agent is an agent of the same organization.
 */
export const AGENT_MCP_PURPOSE = "agent-mcp";

export type AgentMcpMode = "off" | "read" | "read_and_request";

export type AgentCaller = {
  agent: { id: string; name: string; displayName: string | null; organizationId: string };
  firewallId: string;
  mode: AgentMcpMode;
};

type GateClaims = { vmId: string; purpose?: unknown; agentVmId?: unknown; bodySha256?: unknown };

export class AgentAuthError extends Error {
  constructor(
    public readonly status: 401 | 403,
    message: string,
  ) {
    super(message);
  }
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export async function verifyAgentMcpRequest(request: Request, body: string): Promise<AgentCaller> {
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) throw new AgentAuthError(401, "Missing firewall token");
  const token = header.slice(7);
  const decoded = jwt.decode(token) as GateClaims | null;
  if (!decoded?.vmId) throw new AgentAuthError(401, "Invalid firewall token");

  const [firewall] = await db.select().from(vm).where(eq(vm.id, decoded.vmId)).limit(1);
  // Only a firewall signs for an agent. An agent box's own key signs nothing here.
  if (!firewall?.vmPublicKey || firewall.role !== "mitm") throw new AgentAuthError(401, "Invalid firewall token");
  // An adopted firewall nobody confirmed yet relays nothing (docs/plans/byoc.md §2).
  if (firewall.provider === "adopted" && !firewall.adoption?.confirmedAt) throw new AgentAuthError(401, "Invalid firewall token");

  let claims: GateClaims;
  try {
    // The gate signs for 30 s. A token with no expiry, or older than a minute, is refused: the
    // body hash binds it to one call, and that call must not be replayable later.
    const key = await importSPKI(firewall.vmPublicKey, "EdDSA");
    claims = (await jwtVerify(token, key, { algorithms: ["EdDSA"], maxTokenAge: "60s", requiredClaims: ["exp", "iat"] })).payload as GateClaims;
  } catch {
    throw new AgentAuthError(401, "Invalid firewall token");
  }
  if (claims.purpose !== AGENT_MCP_PURPOSE) throw new AgentAuthError(401, "Wrong token purpose");
  if (claims.bodySha256 !== sha256Hex(body)) throw new AgentAuthError(401, "Body does not match the token");
  if (typeof claims.agentVmId !== "string") throw new AgentAuthError(401, "Invalid firewall token");
  if (firewall.access?.controlplaneMcp !== true) throw new AgentAuthError(403, "Update your firewall to use ControlClaw tools");

  const [row] = await db
    .select({
      id: vm.id,
      name: vm.name,
      metadata: vmConfig.metadata,
      role: vm.role,
      status: vm.status,
      organizationId: vm.organizationId,
      mode: organization.agentMcp,
      override: vm.agentMcp,
    })
    .from(vm)
    .innerJoin(organization, eq(organization.id, vm.organizationId))
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.id, claims.agentVmId), eq(vm.organizationId, firewall.organizationId)))
    .limit(1);
  if (!row || row.role !== "openclaw" || row.status === "deleting") throw new AgentAuthError(403, "Unknown agent");

  return {
    agent: { id: row.id, name: row.name, displayName: row.metadata?.displayName ?? null, organizationId: row.organizationId },
    firewallId: firewall.id,
    mode: effectiveAgentMcp(row.mode, row.override ?? null),
  };
}
