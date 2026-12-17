# Background jobs and scheduled sweeps

The console does some work after the request that asked for it has ended: updating an organization's
boxes, creating several agents from a template, a resize, investigating a finding. It also runs
sweeps on a schedule: refilling the ready pool, opening problems, taking backups. This page says what
runs them in the cloud and in a self-hosted console, and what happens when the process stops.

## What runs where

| | Cloud (`JOBS_RUNNER=inngest`, the default) | Self-hosted (`JOBS_RUNNER=local`) |
| --- | --- | --- |
| The 15 jobs started by events (`lib/inngest/index.ts`) | Inngest, through `/api/inngest` | The console's own process |
| The 22 scheduled sweeps (`app/(cron)/lib/jobs.ts`) | Vercel Cron, through `/api/cron/<job>` | A timer in the console's own process |
| Where a run is recorded | Inngest's dashboard | The `job` table |

The cloud is unchanged. `JOBS_RUNNER=local` needs no Inngest server and no scheduler container: one
Node process and Postgres.

The scheduled sweeps are described in [`docs/ops/cron.md`](../../../../docs/ops/cron.md). Both runners
run them through the same `runCronJob`, with the same `cron_lease` row, logs and step budget.

## How the code uses it

A job is declared with `defineJob(options, trigger, handler)` from `lib/jobs.ts` and started with
`jobs.send(event)`. The options are Inngest's: `id`, `name`, `retries`, `concurrency`, `singleton`,
`timeouts` and `onFailure`. The handler gets `event`, `step` (`run`, `sleep`, `sendEvent`), `runId`
and `attempt`.

With `inngest`, `defineJob` is `inngest.createFunction` and `jobs.send` is `inngest.send`. Every
definition makes the Inngest function with either runner, so the list Inngest registers does not
depend on the environment. With `local`, `/api/inngest` answers 404, so an Inngest server pointed at
it by mistake cannot run a job a second time.

A new job goes in a file under `app/<module>/lib/inngest/` and in the list in `lib/inngest/index.ts`.
Its concurrency or singleton key must be `event.data.<field>`, or string literals and such fields
joined with `+`. The local runner refuses other expressions; `lib/jobs.test.ts` checks every job.

## The local runner

`instrumentation.ts` starts it when the server starts, once per process. It survives `next dev`
reloading modules.

- **A run is a row.** `jobs.send` inserts one row per job the event starts, then wakes the runner.
  The runner also looks for due rows every 5 seconds. It takes a row with one short `update`, and
  holds no transaction or connection while a handler runs or sleeps.
- **Steps are saved.** `step.run` saves what the step returned, through JSON as Inngest does (a
  `Date` comes back as a string). When a run starts again, each finished step returns its saved
  result and does not run again.
- **Sleeps are saved.** `step.sleep` saves when it ends and marks the row `sleeping` until then. A
  sleeping run does not count against the limit of 25 runs executing at once.
- **Branches side by side.** A handler can run steps and sleeps at the same time (`update-org-boxes`
  waits for every agent at once). The row is `running` while any step is in progress, and
  `sleeping` until the earliest wake-up only when every branch is asleep.
- **Retries.** `retries` counts failures since the last step that succeeded, as Inngest counts them
  per step. A failed step runs again after 10 s, 20 s, 40 s and so on, up to 10 minutes. When the
  retries are used up, the step's error reaches the handler. If the handler throws it, the run fails
  and `onFailure` runs once.
- **Concurrency.** A queue per key, checked when a row is taken, oldest run first. A sleeping run
  keeps its place in the queue. So does a run that started and is waiting again (handed back at a
  stop, waiting for a retry, interrupted): a newer run of its key does not start ahead of it.
  Inngest frees the place during a sleep, so the local runner is stricter here.
- **Singleton.** `mode: "skip"`: a run whose key already has one in progress ends as `skipped`.
- **Two sends of one event id** make one row. Inngest forgets an id after 24 hours; the table keeps it
  until finished rows are deleted, 7 days after they finish.
- **Timeouts.** `start` cancels a run that waited longer to start. `finish` cancels one that ran
  longer, at that moment: the row is `cancelled` and no new step starts. A step in progress cannot be
  stopped; it ends in the background and its result is not saved, and the run's concurrency place
  is free from the cancel on, so a newer run of its key can overlap that step. No job uses them today.
- **A handler never sees a stop.** A shutdown, a retry, a cancel or a lost row is not thrown into the
  handler, where a `catch` could act on it (put a brain back, say). The run's next step or sleep
  simply never returns, and the runner writes the outcome. A handler's `catch` only sees a step
  error once that step's retries are used up, as with Inngest. Steps in progress are waited for;
  plain code between steps in another branch is not, as Inngest does not wait for it either: a
  retry starts after its backoff (10 s at least), long after such code has ended.

### What a stop or a crash does

On SIGTERM or SIGINT the runner stops taking rows and no step or sleep starts or ends any more. The
steps in progress, in every branch of a run, finish and are saved; then the row is handed back,
`queued`, with the earliest wake-up time of its sleeps. A run still in a step after
`JOBS_SHUTDOWN_GRACE_MS` (25 s by default) is left `running` with a lapsed lease, so the next
process treats it as interrupted (below).

Next.js listens for the same signals and exits when its HTTP server has closed, which can be before
the jobs have stopped. Set `NEXT_MANUAL_SIG_HANDLE=true` in a self-hosted console: Next.js then
leaves the signals alone and the runner exits the process when the jobs have stopped.

The process renews its rows every 30 seconds, with a 2-minute lease. If the process dies (a crash,
`kill -9`, a lost machine), its rows are taken again once the lease has run out.

A run that starts again starts at its first step, and every finished step returns its saved result.
What happens to the step that was in progress depends on where the run was:

- **Asleep** (the row was `sleeping`): nothing was in progress. The run wakes at the saved time. This
  is where the long jobs spend most of their time: an update waiting for boxes, a resize, a snapshot,
  a base image build.
- **In a step** (the row was `running`): the step may have stopped half way. This counts as one
  failed attempt, as at Inngest when the worker running a step goes away. A job with retries left
  runs the step again. A job with `retries: 0` fails, and `onFailure` runs.

| Job | Retries | In a step when the process stopped |
| --- | --- | --- |
| `notify-ops-signup`, `notify-ops-agent-created` | 4 | Runs the step again. It claims the email before sending, so one email goes out. |
| `billing-expiry-on-change` | 2 | Runs again. The sweep claims each warning, stop and restart before doing it. |
| `provision-agent-on-payment` | 2 | Runs the step again, as Inngest would. Cloud only: excluded with payments. |
| `ready-pool-reconcile`, `ready-pool-watch-claim` | 2 | Runs again. Both work from the pool's saved state, behind its lease. |
| `watch-vm-snapshot`, `snapshot-then-delete-vm` | 2, 3 | Polls again. A teardown left half done is finished by the nightly `prune-vm-snapshots`. |
| `create-agent-batch` | 0 | Fails. `agent-batch-sweep` settles the batch after 20 minutes. |
| `update-org-boxes` | 0 | Fails. `update-batch-sweep` settles the batch, as it does for a lost Inngest run. |
| `resize-vm-box` | 0 | Fails. `resize-sweep` settles the resize after 45 minutes. |
| `rebuild-base-image` | 0 | Fails. `onFailure` deletes the build server and sends the alert; `base-image-check` asks again within the hour. |
| `ai-review-investigate-finding` | 0 | Fails. `log-review-flush` sends a finding whose job never started again, and gives up on one after 10 minutes. |
| `ai-review-answer-question` | 0 | Fails. The flush gives up on the question; the person can ask again. |
| `delete-brain-after-backup` | 0 | Fails. Nothing settles it: the brain stays "deleting" until someone deletes it again. Inngest has the same gap today. |

No handler had to change: the jobs that must not repeat a half-done step have no retries, so they fail
and their sweeps settle them, as with Inngest.

## How to see a stuck job

In the console's database:

```sql
-- What is queued, running or asleep, oldest first.
select id, function_id, state, attempts, starts, run_after, locked_until, owner, error
from job where state in ('queued', 'running', 'sleeping') order by created_at;

-- What failed in the last day, and why.
select function_id, event_id, error, finished_at from job
where state = 'failed' and finished_at > now() - interval '1 day' order by finished_at desc;

-- One run's steps: what each returned, and when each sleep ends (`sleepUntil`, epoch ms).
select steps from job where id = '<run id>';
```

- **`queued` with `run_after` in the past.** Its concurrency queue is full: look for a `running` or
  `sleeping` row with the same `concurrency_key`, or an older one with `starts` above 0 that is
  waiting again (its retry's `run_after`, or a hand-back). Or no process runs jobs: check
  `JOBS_RUNNER=local` and the `[jobs] local runner started` line in the log. An unknown
  `JOBS_RUNNER` value is logged at start and means Inngest.
- **`running` with `locked_until` in the past.** Its process went away. The next poll takes it.
- **`sleeping`.** It wakes at `run_after`.

The logs say `[jobs] <job> <run id>: completed`, `attempt n failed`, `failed`, `skipped` and `handed
back at shutdown`. The scheduled sweeps log `[cron] <job>: done` or `failed`, as on Vercel.

To stop a run that should not go on, set its row's `state` to `cancelled` while it is `queued` or
`sleeping`. A sleeping run sees it when it wakes and runs nothing more. Setting it on a `running` row
does nothing: the process holding it writes over it when the run ends.

## Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `JOBS_RUNNER` | `inngest` | `local` runs the jobs and the sweeps in this process. |
| `JOBS_SHUTDOWN_GRACE_MS` | `25000` | How long a stop waits for the steps in progress. |
| `NEXT_MANUAL_SIG_HANDLE` | unset | Set it to `true` with `local`, so a stop waits for the jobs. |

`CRON_SECRET` is not needed with `local`: the timer calls the sweeps directly, not over HTTP.

## Limits

- One console process. Several processes would each take rows safely, but a concurrency limit is
  only exact within one process, and each would run the cron timer (the lease still stops a sweep
  from running twice at once).
- A minute the process was down is not made up, as on Vercel. A minute the timer fired late for is,
  up to five minutes back.
- A sweep has no hard stop. Past its `maxDuration` plus 30 seconds it is logged as an error
  (`[cron] <job>: still running after …`) and the next tick may start it again; while two late runs
  of one job are still going, it is not started a third time. A schedule that does not parse is
  logged at start and that job does not run.
- The `job` table stays empty in the cloud.
