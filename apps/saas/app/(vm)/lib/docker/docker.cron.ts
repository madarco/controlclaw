import type { CronJob } from "@/app/(cron)/lib/jobs";
import { isSelfHosted } from "@/lib/runtime-env";

/**
 * Scheduled jobs for agents in Docker, for a self-hosted console's own scheduler only
 * (`lib/jobs-local/start.server.ts`), like PGlite's. They are not in `app/(cron)/lib/jobs.ts`, so the
 * cloud has no route or Vercel Cron entry for them and never runs them. On every self-hosted console,
 * even with `DOCKER_AGENTS_ENABLED=false`: agents made before it was turned off keep running and keep
 * their lock. With no Docker rows the sweep reads one empty query.
 *
 * - `docker-egress`: every two minutes, every agent in Docker whose egress is not locked yet is
 *   locked (`outside` disconnected), and one whose first boot ran out of time is stopped and locked,
 *   whether or not anyone has its page open (docs/features/docker-agents.md).
 * - `docker-front-proxy`: every ten minutes, each host's front proxy is synced from the rows again
 *   (`syncFrontProxyRoutes`), so a sync that failed in a create, a delete or a setting change is
 *   retried (docs/features/private-cloud.md, When the console syncs it).
 * - `docker-certs`: daily, the certificates of a console with nothing public (the console relay's
 *   and the boxes' `.localhost` pages) renewed within 90 days of their end (`console-certs.server.ts`).
 */
export const DOCKER_EGRESS_JOB = "docker-egress";
export const DOCKER_FRONT_PROXY_JOB = "docker-front-proxy";
export const DOCKER_CERTS_JOB = "docker-certs";

export function dockerCronJobs(env: NodeJS.ProcessEnv = process.env): Record<string, CronJob> {
  if (!isSelfHosted(env as Parameters<typeof isSelfHosted>[0])) return {};
  return {
    [DOCKER_EGRESS_JOB]: {
      schedule: "*/2 * * * *",
      maxDuration: 300,
      title: "Docker: lock the egress of agents not locked yet; stop and lock one whose first boot ran out of time",
      run: async () => (await import("./docker-provision.server")).sweepDockerEgress(),
    },
    [DOCKER_FRONT_PROXY_JOB]: {
      schedule: "*/10 * * * *",
      maxDuration: 300,
      title: "Docker: sync each host's front proxy with the console's rows",
      run: async () => (await import("./front-proxy.server")).syncAllFrontProxies(),
    },
    [DOCKER_CERTS_JOB]: {
      schedule: "17 4 * * *",
      maxDuration: 300,
      title: "Docker: renew the console relay's and the agents' .localhost certificates",
      run: async () => (await import("./console-certs.server")).renewConsoleCerts(),
    },
  };
}
