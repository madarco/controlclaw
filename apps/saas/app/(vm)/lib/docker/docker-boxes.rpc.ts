import { ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { authedProcedure } from "@/lib/orpc";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { dockerAgentsEnabled } from "@/lib/docker-agents";
import { dockerMemorySchema, hostIdSchema } from "./docker-hosts.schema";
import { ProvisioningError } from "../provisioning-error";

/**
 * A box in Docker's own settings (docs/plans/docker-provider.md §3.4, stage F5): its memory limit,
 * and what Docker says about it. Owners and admins, as for the agent's power.
 */

async function dockerRow(organizationId: string, id: string) {
  if (!dockerAgentsEnabled()) throw new ORPCError("FORBIDDEN", { message: "This console does not create agents in Docker." });
  const row = await db.query.vm.findFirst({ where: and(eq(vm.id, id), eq(vm.organizationId, organizationId), eq(vm.provider, "docker")) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "No such agent in Docker." });
  return row;
}

function need(role: string | null | undefined) {
  if (!hasPermission((role ?? "") as MemberRole, "manageAgents")) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can manage agents" });
}

const setMemory = authedProcedure.input(dockerMemorySchema).handler(async ({ input, context }) => {
  need(context.session.memberRole);
  const row = await dockerRow(context.session.organizationId, input.id);
  try {
    const { setDockerBoxMemory } = await import("./docker-provision.server");
    await setDockerBoxMemory(row, input.gb);
  } catch (error) {
    if (error instanceof ProvisioningError) throw new ORPCError("BAD_REQUEST", { message: error.message, cause: error });
    throw new Error("The memory could not be changed.", { cause: error });
  }
  return { id: row.id, ramGb: input.gb };
});

const state = authedProcedure.input(hostIdSchema).handler(async ({ input, context }) => {
  const row = await dockerRow(context.session.organizationId, input.id);
  const { dockerBoxState } = await import("./docker-provision.server");
  try {
    const s = await dockerBoxState(row);
    return { id: row.id, state: s.state, memoryMb: s.memoryMb, privateIp: s.privateIp, container: row.docker?.container ?? null, dockerInside: !!row.docker?.dockerInside };
  } catch (error) {
    throw new ORPCError("BAD_GATEWAY", { message: "The agent's Docker host could not be reached.", cause: error });
  }
});

export const dockerBoxesRouter = { setMemory, state };
