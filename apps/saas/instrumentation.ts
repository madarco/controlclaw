import * as Sentry from "@sentry/nextjs";

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("./sentry.server.config");
    // A self-hosted console runs its background jobs and cron sweeps in this process
    // (docs/features/background-jobs.md). The cloud uses Inngest and Vercel Cron instead.
    // Read as `jobsRunner()` in lib/jobs.ts does: anything but `local` is Inngest. An unknown value
    // is said at boot, since a self-hosted console with it runs no jobs at all.
    const runner = process.env.JOBS_RUNNER?.trim().toLowerCase();
    if (runner === "local") {
      const { startLocalJobs } = await import("./lib/jobs-local/start.server");
      startLocalJobs();
    } else if (runner && runner !== "inngest") {
      console.error(`[jobs] JOBS_RUNNER="${process.env.JOBS_RUNNER}" is not "inngest" or "local"; using Inngest, so no job runs in this process`);
    }
    // The nightly VACUUM and backup of a PGlite folder run on the local scheduler only.
    if (process.env.DB_DRIVER === "pglite" && runner !== "local") {
      console.warn("[pglite] JOBS_RUNNER is not local, so the nightly VACUUM and backup do not run in this process");
    }
    // A self-hosted console with no account yet prints the setup token for its first run
    // (docs/features/self-hosted.md). Read as `isSelfHosted()` does; the import stays out of the cloud.
    if (process.env.SELF_HOSTED === "true" && process.env.VERCEL_ENV !== "production") {
      const { emailSettingsWarning } = await import("./lib/email");
      const warning = emailSettingsWarning();
      if (warning) console.warn(warning);
      const { announceSetup } = await import("./lib/self-hosted/setup-state.server");
      await announceSetup({ always: true }).catch((error) => console.error("[setup] could not check for a first account", error));
    }
    // Agents in Docker are kept locked to the firewall by a sweep on the local scheduler
    // (docs/features/docker-agents.md). Without `JOBS_RUNNER=local` nothing runs it: said at start.
    if (process.env.SELF_HOSTED === "true" && process.env.VERCEL_ENV !== "production" && runner !== "local") {
      await import("./app/(vm)/lib/docker/docker-provision.server")
        .then(async (m) => {
          const n = await m.countDockerAgents();
          if (n > 0) {
            console.warn(
              `[docker] ${n} agent(s) in Docker and JOBS_RUNNER is not local: nothing keeps their egress locked to the firewall or stops one whose first boot hangs, except someone opening its page. Set JOBS_RUNNER=local.`,
            );
          }
        })
        .catch((error) => console.error("[docker] could not count the agents in Docker at start-up", error));
    }
    // SSH connections to Docker hosts leave a folder with a private key while they last; a crash
    // or a kill leaves it behind. Remove this user's before the first request (docs/features/private-cloud.md).
    if (process.env.SELF_HOSTED === "true" && process.env.VERCEL_ENV !== "production") {
      await import("./app/(vm)/lib/docker/ssh-folders.server")
        .then((m) => {
          const removed = m.sweepSshFolders();
          if (removed) console.info(`[docker] removed ${removed} SSH folder(s) left by an earlier run`);
        })
        .catch((error) => console.error("[docker] could not sweep old SSH folders", error));
    }
    // The console in its container makes its two CAs in the data volume at its first start, so
    // `controlclaw console trust-ca` finds the pages CA at once (docs/features/docker-agents.md).
    if (process.env.SELF_HOSTED === "true" && process.env.VERCEL_ENV !== "production" && process.env.CC_CONSOLE_CONTAINER) {
      await import("./app/(vm)/lib/docker/console-private.server")
        .then(async (m) => {
          await Promise.all([m.consoleCa("callback"), m.consoleCa("pages")]);
          // Its relay back on its network (`console down` took it off): boxes reach it again.
          const { localTarget } = await import("./app/(vm)/lib/docker/docker-target.server");
          const { installId } = await import("./app/(vm)/lib/cloud-setup.server");
          if ((await m.reattachConsoleRelay(localTarget(), await installId())) === "ok") console.info("[console-relay] on the console's network");
        })
        .catch((error) => console.error("[console-ca] could not make or read this console's CAs, or bring its relay back", error));
    }
    // Remote access with Tailscale, on its own: a relay or CA failure above must not leave links on
    // localhost. Its container back on the network, the console's ts.net address known.
    if (process.env.SELF_HOSTED === "true" && process.env.VERCEL_ENV !== "production" && process.env.CC_CONSOLE_CONTAINER) {
      await import("./app/(tailscale)/lib/remote-access.server")
        .then((ra) => ra.loadRemoteAccessAtStart())
        .then((name) => name && console.info(`[console-tailnet] on the tailnet as ${name}`))
        .catch((error) => console.error("[console-tailnet] could not bring Remote access back", error));
    }
    // A self-hosted console keeps the firewall and the SSH key it made on first use in its database.
    // Read them before the first request, so a /ready after a restart finds the default firewall to
    // swap out (docs/plans/own-cloud-key.md §1.2).
    if (process.env.SELF_HOSTED === "true" && process.env.VERCEL_ENV !== "production") {
      await import("./app/(vm)/lib/cloud-setup.server")
        .then(async (m) => {
          await m.loadCloudSetup();
          console.info(`[cloud-setup] ${m.describeCloudSetup()}`);
        })
        .catch((error) => console.error("[cloud-setup] could not read this console's setup at start-up", error));
    }
  }

  if (process.env.NEXT_RUNTIME === "edge") {
    await import("./sentry.edge.config");
  }
}

export const onRequestError = Sentry.captureRequestError;
