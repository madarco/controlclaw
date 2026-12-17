import { ORPCError } from "@orpc/server";
import type { DockerHostUse } from "./docker-hosts.types";
import { authedProcedure } from "@/lib/orpc";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { dockerAgentsEnabled } from "@/lib/docker-agents";
import { isSelfHosted } from "@/lib/runtime-env";
import { addSshHostSchema, hostIdSchema, removeHostSchema, setPublicNamesSchema, trustHostKeySchema } from "./docker-hosts.schema";
import { syncFrontProxyRoutes } from "./front-proxy.server";
import { DockerHostError } from "./docker-target.server";
import {
  addLocalHost,
  addSshHost,
  checkDockerHost,
  dockerHostsUse,
  listDockerHosts,
  removeDockerHost,
  scanDockerHostKey,
  setDockerHostPublicNames,
  trustDockerHostKey,
} from "./docker-hosts.server";

/**
 * Docker hosts (docs/plans/docker-provider.md §5): a self-hosted console only. Owners and admins,
 * as for the firewall: a Docker host is root on that machine.
 */

function need(role: string | null | undefined) {
  if (!hasPermission((role ?? "") as MemberRole, "manageFirewall")) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can do this." });
}

function needEnabled() {
  if (!dockerAgentsEnabled()) throw new ORPCError("FORBIDDEN", { message: "This console does not create agents in Docker." });
}

/** `DockerHostError` carries a sentence for the person; anything else is not shown. */
async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof DockerHostError) throw new ORPCError("BAD_REQUEST", { message: error.message, cause: error });
    throw new Error("The Docker host could not be changed.", { cause: error });
  }
}

/**
 * The cloud refuses every procedure. A self-hosted console with `DOCKER_AGENTS_ENABLED=false` still
 * answers `list` (the page says it is off) and `remove` (it deletes only the console's row and key:
 * turning the feature off must not strand keys that are root on those servers).
 */
function needSelfHosted() {
  if (!isSelfHosted()) throw new ORPCError("FORBIDDEN", { message: "This console does not create agents in Docker." });
}

const list = authedProcedure.handler(async ({ context }) => {
  need(context.session.memberRole);
  needSelfHosted();
  if (!dockerAgentsEnabled()) return { enabled: false as const, hosts: [], use: {} as Record<string, DockerHostUse> };
  const [hosts, use] = await Promise.all([listDockerHosts(context.session.organizationId), dockerHostsUse(context.session.organizationId)]);
  return { enabled: true as const, hosts, use };
});

const addLocal = authedProcedure.handler(async ({ context }) => {
  need(context.session.memberRole);
  needEnabled();
  return guarded(() => addLocalHost(context.session.organizationId, context.session.userId));
});

const addSsh = authedProcedure.input(addSshHostSchema).handler(async ({ input, context }) => {
  need(context.session.memberRole);
  needEnabled();
  return guarded(() => addSshHost(context.session.organizationId, context.session.userId, input));
});

const scanKey = authedProcedure.input(hostIdSchema).handler(async ({ input, context }) => {
  need(context.session.memberRole);
  needEnabled();
  return guarded(() => scanDockerHostKey(context.session.organizationId, input.id));
});

const trustKey = authedProcedure.input(trustHostKeySchema).handler(async ({ input, context }) => {
  need(context.session.memberRole);
  needEnabled();
  return guarded(() => trustDockerHostKey(context.session.organizationId, context.session.userId, input.id, input.fingerprint));
});

const check = authedProcedure.input(hostIdSchema).handler(async ({ input, context }) => {
  need(context.session.memberRole);
  needEnabled();
  return guarded(() => checkDockerHost(context.session.organizationId, input.id));
});

/**
 * Saves how the agents are named, then brings the host's front proxy in step. The setting is kept
 * even when the host cannot be reached: the answer then says so, and the next create or delete
 * applies it.
 */
const setPublicNames = authedProcedure.input(setPublicNamesSchema).handler(async ({ input, context }) => {
  need(context.session.memberRole);
  needEnabled();
  const host = await guarded(() => setDockerHostPublicNames(context.session.organizationId, input.id, input.names));
  let proxy: string | null = null;
  try {
    await syncFrontProxyRoutes(host.id);
  } catch (error) {
    console.warn("[docker] front proxy sync after a names change failed", { host: host.id, error });
    proxy = error instanceof DockerHostError ? error.message : "The console could not update the host's front proxy. The console's log has the details.";
  }
  return { host, proxyProblem: proxy };
});

const remove = authedProcedure.input(removeHostSchema).handler(async ({ input, context }) => {
  need(context.session.memberRole);
  needSelfHosted();
  // Forgetting boxes deletes agents' rows: an owner or admin who may manage agents, as for a delete.
  if (input.forgetBoxes && !hasPermission((context.session.memberRole ?? "") as MemberRole, "manageAgents")) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can do this." });
  await guarded(() => removeDockerHost(context.session.organizationId, input.id, { forgetBoxes: input.forgetBoxes, actorUserId: context.session.userId }));
  return { ok: true as const };
});

export const dockerHostsRouter = { list, addLocal, addSsh, scanKey, trustKey, check, setPublicNames, remove };
