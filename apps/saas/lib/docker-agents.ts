import { isSelfHosted } from "@/lib/runtime-env";

/**
 * Whether this console works with Docker hosts at all (docs/plans/docker-provider.md): the Docker
 * servers page, its procedures and tools, and creating agents there (New agent's Where it runs,
 * `createAgent`, `agents_create`). A self-hosted console only (owner, 2026-12-03): never in
 * ControlClaw's cloud, whatever the env says. `DOCKER_AGENTS_ENABLED=false` turns it off on a
 * self-hosted console.
 */
export function dockerAgentsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isSelfHosted(env as Parameters<typeof isSelfHosted>[0])) return false;
  return env.DOCKER_AGENTS_ENABLED?.trim().toLowerCase() !== "false";
}

