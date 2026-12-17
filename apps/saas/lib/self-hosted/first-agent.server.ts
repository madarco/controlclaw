import "server-only";
import { dockerAgentsEnabled } from "@/lib/docker-agents";
import { isSelfHosted } from "@/lib/runtime-env";

/**
 * The first run's second half (docs/features/self-hosted.md, First run): on a console in its
 * container with the Docker socket (`controlclaw console up`), setup adds This machine as a Docker
 * server, names its agents `<agent>.localhost` when the console has no public address, and checks it.
 * The person then lands on `/dashboard/welcome`, which opens New agent with This machine picked.
 *
 * Nothing here blocks the setup: a failure is logged and shows on the welcome page and on Docker
 * servers, with the same words as there. Anywhere else (no container, no socket, Docker agents off)
 * the first run is as before and goes to `/dashboard`.
 */

/** Whether this console offers the first agent right after setup: in its container, Docker agents on. */
export function firstAgentOffered(env: NodeJS.ProcessEnv = process.env): boolean {
  return isSelfHosted(env as Parameters<typeof isSelfHosted>[0]) && dockerAgentsEnabled(env) && !!env.CC_CONSOLE_CONTAINER?.trim();
}

/** This machine added, named and checked for the new organization. Returns where setup goes next. */
export async function prepareThisMachine(organizationId: string, userId: string): Promise<"/dashboard/welcome" | "/dashboard"> {
  if (!firstAgentOffered()) return "/dashboard";
  try {
    const { addLocalHost, checkDockerHost, listDockerHosts, setDockerHostPublicNames } = await import("@/app/(vm)/lib/docker/docker-hosts.server");
    const { privateCallbackEnabled } = await import("@/app/(vm)/lib/docker/console-private");
    const existing = (await listDockerHosts(organizationId)).find((h) => h.kind === "local");
    const host = existing ?? (await addLocalHost(organizationId, userId));
    // Nothing public: its agents' pages at `<agent>.localhost`, served on this machine only.
    if (privateCallbackEnabled() && !host.publicNames) await setDockerHostPublicNames(organizationId, host.id, { mode: "local" });
    // The check reads Docker and the box image's platforms: not waited for. The welcome page shows it.
    void checkDockerHost(organizationId, host.id).catch((error) => console.warn("[setup] the check of This machine failed; it shows on Private cloud", { error }));
    return "/dashboard/welcome";
  } catch (error) {
    console.warn("[setup] could not add This machine as a Docker server; add it from Private cloud", { error });
    return "/dashboard";
  }
}
