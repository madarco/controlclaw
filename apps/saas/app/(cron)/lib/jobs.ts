/**
 * Every scheduled sweep that runs on Vercel Cron (docs/ops/cron.md).
 *
 * This list is the one place a job is defined. From it:
 * - each job has a route, `app/(cron)/api/cron/<name>/route.ts`, whose `maxDuration` must equal the
 *   one here (Next.js reads it from the file, so it cannot be imported);
 * - `vercel.json`'s `crons` are written by `pnpm cron sync` (`scripts/cron.ts`);
 * - the table in docs/ops/cron.md is printed by `pnpm cron list --markdown`.
 * `jobs.test.ts` fails when any of the three disagrees with this file.
 *
 * Each `run` imports its module when it runs, so importing this file loads no database code: the
 * test, the script and every route can read the list cheaply.
 *
 * Event-driven, multi-step work stays in Inngest (`lib/inngest/index.ts`).
 *
 * A cloud-only job (`billing-expiry`) is defined in its private folder and spread in from a slot,
 * with its route there too (`routesDir`, docs/plans/oss-fleet-seam.md).
 */
import { billingCronJobs } from "@/lib/edition/billing.cron";

/** What a job's `run` gets. `steps` runs named parts in order and logs a failed one with the job's name. */
export type CronContext = {
  job: string;
  steps: (list: ReadonlyArray<readonly [id: string, run: () => Promise<unknown>]>, opts?: { stopOnError?: boolean }) => Promise<Record<string, unknown>>;
};

export type CronJob = {
  /** Five-field cron expression, UTC. Pro plans run each within its minute. */
  schedule: string;
  /** Seconds. The route's `maxDuration`; the job's lease lasts a little longer (`lease.server.ts`). */
  maxDuration: number;
  /** One line for the docs and the logs. */
  title: string;
  run: (ctx: CronContext) => Promise<unknown>;
  /**
   * Where the job's route folder is, relative to `apps/saas`, when it is not `app/(cron)/api/cron`.
   * A cloud-only job keeps its route in its private folder (docs/plans/oss-fleet-seam.md).
   */
  routesDir?: string;
  /**
   * Runs only in our cloud. A self-hosted console (`SELF_HOSTED=true`) skips it: the ready pool,
   * the base image builds that track our Ansible `main`, and billing (docs/plans/own-cloud-key.md §6).
   */
  cloudOnly?: true;
};

/** The folder a job's route is in, by default. */
export const DEFAULT_ROUTES_DIR = "app/(cron)/api/cron";

export const CRON_JOBS = {
  "ready-pool-reconcile": {
    cloudOnly: true,
    schedule: "*/2 * * * *",
    maxDuration: 300,
    title: "Reconcile ready pairs: refill, retire, and resume interrupted claims",
    run: async () => (await import("@/app/(vm)/lib/ready-pool.server")).reconcileReadyPool(),
  },
  "problems-sweep": {
    schedule: "*/5 * * * *",
    maxDuration: 300,
    title: "Open and close problems",
    run: async () => (await import("@/app/(problems)/lib/problems.server")).sweepProblems(),
  },
  "log-review-flush": {
    schedule: "*/5 * * * *",
    maxDuration: 120,
    title: "Email AI Log Review findings the 15-minute throttle held back",
    run: async () => ({ emailed: await (await import("@/app/(mitm)/lib/log-review-notify.server")).flushHeldFindings() }),
  },
  "agent-batch-sweep": {
    schedule: "*/10 * * * *",
    maxDuration: 300,
    title: "End agent batches nobody finished, and close skill hand-outs past their time",
    run: async ({ steps }) => {
      const [batches, skills] = await Promise.all([import("@/app/(agents)/lib/agent-batch.server"), import("@/app/(skills)/lib/skill-installs.server")]);
      return steps([
        ["sweep", () => batches.finishStuckAgentBatches()],
        ["close-stale-skill-starts", () => skills.closeStaleStarts()],
      ]);
    },
  },
  "ai-quota-sync": {
    schedule: "*/15 * * * *",
    maxDuration: 300,
    title: "Sync included AI token usage from the AI Gateway",
    run: async () => (await import("@/app/(llm)/lib/included-ai.server")).runSyncIncludedAi(),
  },
  // Five minutes after `ai-quota-sync`, so a slow gateway does not have both waiting on it.
  "gateway-credit-check": {
    schedule: "5,20,35,50 * * * *",
    maxDuration: 120,
    title: "Check ControlClaw's own AI Gateway credit balance",
    run: async () => (await import("@/app/(llm)/lib/gateway-credit.server")).runCheckGatewayCredit(),
  },
  "permission-requests-expire": {
    schedule: "*/15 * * * *",
    maxDuration: 300,
    title: "Expire permission requests, Save as template drafts and template proposals past their time",
    run: async ({ steps }) => {
      const [requests, capture, proposals] = await Promise.all([
        import("@/app/(requests)/lib/expire.server"),
        import("@/app/(templates)/lib/template-capture.server"),
        import("@/app/(templates)/lib/template-proposal.server"),
      ]);
      return steps([
        ["expire", () => requests.expirePermissionRequests()],
        ["template-drafts", () => capture.sweepCaptureDrafts()],
        ["template-proposals", () => proposals.sweepTemplateProposals()],
      ]);
    },
  },
  "ssh-grants-expire": {
    schedule: "*/15 * * * *",
    maxDuration: 300,
    title: "Close shell-access grants past their window",
    run: async () => (await import("@/app/(ssh)/lib/ssh-access.server")).sweepExpiredSshGrants(),
  },
  "resize-sweep": {
    schedule: "*/15 * * * *",
    maxDuration: 300,
    title: "Settle resizes nobody finished",
    run: async () => (await import("@/app/(vm)/lib/resize.server")).finishStuckResizes(),
  },
  "update-batch-sweep": {
    schedule: "*/30 * * * *",
    maxDuration: 300,
    title: "Settle organization updates nobody finished",
    run: async () => ({ settled: await (await import("@/app/(vm)/lib/update-all.server")).finishStuckUpdateBatches() }),
  },
  // Each organization has its own hour, so this is many small runs across the day.
  backups: {
    schedule: "7 * * * *",
    maxDuration: 800,
    title: "Delete expired backups, then take the organizations' daily backups",
    run: async ({ steps }) => {
      const backups = await import("@/app/(backups)/lib/backups.server");
      // Retention first, so a store that is filling up is relieved before more is added to it.
      return steps([
        ["delete-expired", () => backups.deleteExpired(null)],
        ["take-backups", () => backups.runScheduledBackups()],
      ]);
    },
  },
  "auto-updates": {
    schedule: "11 * * * *",
    maxDuration: 300,
    title: "Start the nightly automatic updates of organizations whose window has come",
    run: async ({ steps }) => {
      const schedule = await import("@/app/(vm)/lib/auto-update-schedule.server");
      const due = await schedule.dueAutoUpdateOrganizations(new Date());
      // Each one only opens a batch and sends `org/update.requested`; the update runs in Inngest.
      // A compare-and-set per organization makes a repeated tick harmless.
      return steps(due.map((id) => [`org-${id}`, () => schedule.runScheduledAutoUpdate(id, new Date())] as const));
    },
  },
  "problems-email": {
    schedule: "17 * * * *",
    maxDuration: 300,
    title: "Email owners and admins about new problems, and prune resolved ones after 30 days",
    run: async ({ steps }) => {
      const [email, problems] = await Promise.all([import("@/app/(problems)/lib/problems-email.server"), import("@/app/(problems)/lib/problems.server")]);
      return steps([
        ["email", () => email.emailProblems()],
        ["prune", async () => ({ pruned: await problems.pruneResolvedProblems() })],
      ]);
    },
  },
  "base-image-check": {
    cloudOnly: true,
    schedule: "17 * * * *",
    maxDuration: 120,
    title: "Ask Inngest for a base image build when the production Ansible tip has no promoted image",
    run: async () => (await import("@/app/(vm)/lib/base-image-schedule.server")).requestDueBaseImageRebuild(),
  },
  "agent-memory-reconcile": {
    schedule: "23 * * * *",
    maxDuration: 300,
    title: "Put memory search on the agents that should have it; re-push the brains' keys, models and agents' automatic saving",
    run: async ({ steps }) => {
      const [memory, brain] = await Promise.all([import("@/app/(llm)/lib/memory-search.server"), import("@/app/(brain)/lib/brain-llm.server")]);
      return steps([
        ["agents", () => memory.runReconcileAgentMemory()],
        ["brain-keys", () => brain.runReconcileBrainKeys()],
        // The brain's model and each agent's "Save what it learns automatically" (T-217): a rebuilt
        // box comes up without them. A step of its own, so a slow box cannot fail the key push.
        ["brain-settings", async () => (await import("@/app/(brain)/lib/brain-settings.server")).runReconcileBrainSettings()],
      ]);
    },
  },
  // The cloud's billing jobs (`billing-expiry`); none in a build without app/(payments).
  ...billingCronJobs,
  "prune-activity": {
    schedule: "0 3 * * *",
    maxDuration: 800,
    title: "Delete agent activity rows past retention (routine network rows after 3 days), and expired host lookups",
    run: async () => {
      const pruned = await (await import("@/app/(activity)/lib/retention.server")).pruneAgentActivity();
      // AI Log Review's DNS and RDAP answers (docs/plans/ai-log-review-agent.md): a small table.
      await (await import("@/app/(mitm)/lib/net-lookup.server")).pruneNetLookupCache();
      return pruned;
    },
  },
  // The nightly prunes are fifteen minutes apart, more than the 800 s each may take, so they run one
  // after another as they did inside the single Inngest function.
  "prune-egress-hourly": {
    schedule: "15 3 * * *",
    maxDuration: 800,
    title: "Prune the Firewall Overview's hourly counts and set the last 2 days from the raw rows",
    run: async ({ steps }) => {
      const { PRUNE_EGRESS_STEPS } = await import("@/app/(activity)/lib/retention.server");
      return steps(PRUNE_EGRESS_STEPS.map((s) => [s.id, () => s.run(new Date())] as const));
    },
  },
  "prune-stats": {
    schedule: "45 3 * * *",
    maxDuration: 800,
    title: "Prune rule, team chat, brain and session stats; roll up and prune agent metrics",
    run: async ({ steps }) => {
      const [{ PRUNE_STATS_STEPS }, adopt] = await Promise.all([import("@/app/(activity)/lib/retention.server"), import("@/app/(vm)/lib/adopt.server")]);
      return steps([
        ...PRUNE_STATS_STEPS.map((s) => [s.id, () => s.run(new Date())] as const),
        // Adopting machines (docs/plans/byoc.md): codes spent or expired a day ago, and agent rows
        // whose pairing code was never used.
        ["adoption-codes", () => adopt.sweepAdoptionCodes()] as const,
        ["unpaired-adopted-agents", () => adopt.sweepUnpairedAgents()] as const,
        ["removed-adopted-firewalls", () => adopt.sweepRemovedFirewalls()] as const,
      ]);
    },
  },
  "prune-oauth-clients": {
    schedule: "40 3 * * *",
    maxDuration: 120,
    title: "Remove MCP clients nobody connected within a day",
    run: async () => (await import("@/app/(mcp)/lib/prune-clients.server")).pruneUnusedOAuthClients(),
  },
  "prune-vm-snapshots": {
    schedule: "20 4 * * *",
    maxDuration: 800,
    title: "Settle stuck VM snapshots, delete expired ones, finish deferred teardowns",
    run: async ({ steps }) => {
      const [snapshots, follow] = await Promise.all([import("@/app/(vm)/lib/snapshots.server"), import("@/app/(vm)/lib/snapshot-teardown.server")]);
      // In order, and stop at the first failure: an expiry or a deferred teardown must be decided on
      // what the provider actually did, not on a row the first step could not settle.
      return steps(
        [
          ["poll-stuck", () => snapshots.pollStuckSnapshots()],
          ["expire", () => snapshots.pruneExpiredSnapshots()],
          ["finish-stuck-teardowns", () => follow.finishStuckTeardowns()],
        ],
        { stopOnError: true },
      );
    },
  },
  "prune-exit-usage": {
    schedule: "25 4 * * *",
    maxDuration: 120,
    title: "Delete residential exit usage rows past 90 days",
    run: async () => {
      const exit = await import("@/app/(mitm)/lib/exit-allowance.server");
      return { removed: await exit.pruneUsageReports(), retentionDays: exit.EXIT_USAGE_RETENTION_DAYS };
    },
  },
} as const satisfies Record<string, CronJob>;

export type CronJobName = keyof typeof CRON_JOBS;

export const CRON_JOB_NAMES = Object.keys(CRON_JOBS) as CronJobName[];

/** The path Vercel calls. No trailing slash: Vercel Cron does not follow redirects. */
export function cronPath(name: CronJobName): string {
  return `/api/cron/${name}`;
}

/** The job table in docs/ops/cron.md (`pnpm cron list --markdown`). */
export function cronJobsMarkdown(): string {
  const rows = CRON_JOB_NAMES.map((name) => {
    const j: CronJob = CRON_JOBS[name];
    return `| \`${name}\` | \`${j.schedule}\` | ${j.maxDuration} s | ${j.title} |`;
  });
  return ["| Job | Schedule (UTC) | Max duration | What it does |", "| --- | --- | --- | --- |", ...rows].join("\n");
}

/** The folder, relative to `apps/saas`, that holds a job's route folder. */
export function cronRoutesDir(name: CronJobName): string {
  const job: CronJob = CRON_JOBS[name];
  return job.routesDir ?? DEFAULT_ROUTES_DIR;
}

/** The `crons` array for `vercel.json`, in the registry's order. */
export function vercelCrons(): Array<{ path: string; schedule: string }> {
  return CRON_JOB_NAMES.map((name) => ({ path: cronPath(name), schedule: CRON_JOBS[name].schedule }));
}
