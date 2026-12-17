import { everyMs, everyText, MAIN_SESSION, scheduleKey } from "../ids.js";
import { isObject } from "../util.js";
import { cli, jsonFrom, type Cli } from "./openclaw.js";
import { cleanTimeZone, lastLine, logOutput, StepFailure, type Context, type Kind, type StepFor } from "./types.js";

/**
 * A scheduled job in OpenClaw's own scheduler (docs/plans/template-schedule-mcp-steps.md). Jobs are
 * kept in OpenClaw's state and are read and changed only through its running gateway
 * (`openclaw cron list|add`); nothing restarts.
 *
 * The step adds the job when there is none. A job that is there is the step's whether it was paused
 * or moved to another time: a person did that, and it is kept. The job is added under a key of
 * ours, with which OpenClaw changes that job instead of making a second, so two runs at once still
 * leave one job.
 *
 * One thing is corrected on a job that is there: a job that is to send its answer and is tied to no
 * conversation. OpenClaw 2026.9 runs such a job and then refuses to deliver, every time, so the
 * brief the Chief of staff's script made before this kind existed never reached anyone. The step
 * says it does not hold, with that reason, and its apply ties the job to the agent's main
 * conversation. Nothing else about the job is touched: its time, its message and whether it is
 * paused are its person's.
 */

const READ_MS = 30_000;
const WRITE_MS = 60_000;
/** While OpenClaw restarts (it does in an agent's first minutes) its scheduler does not answer. */
const READ_TRIES = 9;
const READ_RETRY_MS = 10_000;

/** A job as `openclaw cron list --json` gives it; only what a step can say. */
export type ListedJob = {
  id?: unknown;
  name?: unknown;
  declarationKey?: unknown;
  enabled?: unknown;
  schedule?: { kind?: unknown; expr?: unknown; tz?: unknown; everyMs?: unknown };
  sessionTarget?: unknown;
  sessionKey?: unknown;
  payload?: { kind?: unknown; message?: unknown };
  delivery?: { mode?: unknown; channel?: unknown; to?: unknown };
};

/** Every job, paused ones too. Null when OpenClaw gave no list that can be read. */
export async function listJobs(box: Cli, timeoutMs = READ_MS): Promise<ListedJob[] | null> {
  const result = await cli(box, ["cron", "list", "--all", "--json"], timeoutMs);
  if (result.code !== 0) return null;
  let answer: unknown;
  try {
    answer = jsonFrom(result.stdout);
  } catch {
    return null;
  }
  const jobs = Array.isArray(answer) ? answer : isObject(answer) && Array.isArray(answer.jobs) ? answer.jobs : null;
  return jobs ? (jobs.filter(isObject) as ListedJob[]) : null;
}

/** A list that cannot be read is not "no job": adding one then could make a second. */
async function jobs(ctx: Context): Promise<ListedJob[]> {
  for (let attempt = 1; ; attempt++) {
    const found = await listJobs(ctx);
    if (found) return found;
    if (attempt >= READ_TRIES) throw new StepFailure("OpenClaw's list of scheduled jobs could not be read");
    await new Promise((done) => setTimeout(done, ctx.retryWaitMs ?? READ_RETRY_MS));
  }
}

/** The step's job: the one under our key, or else one with its name that nothing declared (made by hand, or by a script). */
export function jobOf(list: ListedJob[], name: string): ListedJob | null {
  return list.find((job) => job.declarationKey === scheduleKey(name)) ?? list.find((job) => job.name === name && !job.declarationKey) ?? null;
}

/** Whether the job's answer reaches a person: it is announced, or the job runs inside a conversation. */
export const jobDelivers = (job: ListedJob) => job.delivery?.mode === "announce" || (job.sessionTarget !== undefined && job.sessionTarget !== "isolated");
/** A job that announces to "the last channel" and is tied to no conversation: OpenClaw refuses to deliver it. */
const cannotDeliver = (job: ListedJob) =>
  job.payload?.kind === "agentTurn" && (job.sessionTarget === undefined || job.sessionTarget === "isolated") && job.delivery?.mode === "announce" && (job.delivery.channel === undefined || job.delivery.channel === "last") && job.delivery.to === undefined && !job.sessionKey;

const zoneOf = (step: StepFor<"openclaw.schedule">, ctx: Pick<Context, "vars">) => step.spec.timeZone ?? cleanTimeZone(ctx.vars.timeZone);
const when = (cron: string | undefined, every: string | undefined, zone: string) => (cron ? `at ${cron} (${zone})` : `every ${every}`);

/** How the job that is there differs from the step, in words; empty when it is the same. */
function changes(step: StepFor<"openclaw.schedule">, job: ListedJob, zone: string): string[] {
  const { cron, every, message, deliver, enabled } = step.spec;
  const found: string[] = [];
  if ((job.enabled !== false) !== enabled) found.push(job.enabled === false ? "paused" : "switched on");
  const schedule = job.schedule ?? {};
  const same = cron ? schedule.kind === "cron" && schedule.expr === cron && (typeof schedule.tz === "string" ? schedule.tz : "UTC") === zone : schedule.kind === "every" && schedule.everyMs === everyMs(every ?? "");
  if (!same) {
    const theirs = schedule.kind === "cron" && typeof schedule.expr === "string" ? when(schedule.expr, undefined, typeof schedule.tz === "string" ? schedule.tz : "UTC") : schedule.kind === "every" && typeof schedule.everyMs === "number" ? `every ${everyText(schedule.everyMs) ?? `${schedule.everyMs} ms`}` : "at another time";
    found.push(`runs ${theirs}`);
  }
  if (job.payload?.kind !== "agentTurn" || job.payload.message !== message) found.push("another message");
  if (jobDelivers(job) !== (deliver === "announce")) found.push(deliver === "announce" ? "its answer is not sent to a channel" : "its answer is sent");
  return found;
}

export const openclawSchedule: Kind<"openclaw.schedule"> = {
  async diff(step, ctx) {
    const { name, cron, every } = step.spec;
    const zone = zoneOf(step, ctx);
    const job = jobOf(await jobs(ctx), name);
    if (!job) return { holds: false, message: `no scheduled job called ${name}; it would run ${when(cron, every, zone)}` };
    if (step.spec.deliver === "announce" && cannotDeliver(job)) return { holds: false, reason: "no-conversation", message: `scheduled job ${name} has no conversation to deliver to: OpenClaw runs it and does not send its answer` };
    const changed = changes(step, job, zone);
    if (changed.length) return { holds: true, kept: true, message: `scheduled job ${name} was changed on this agent, kept as it is (${changed.join("; ")})` };
    return { holds: true, message: `scheduled job ${name} runs ${when(cron, every, zone)}` };
  },
  async apply(step, ctx) {
    const { name, cron, every, message, deliver, enabled } = step.spec;
    // Never a second job. One that is there is left as it is, but for being tied to the agent's conversation.
    const job = jobOf(await jobs(ctx), name);
    if (job) {
      if (deliver !== "announce" || !cannotDeliver(job)) return;
      if (typeof job.id !== "string") throw new StepFailure(`the job ${name} could not be tied to the agent's conversation: OpenClaw gave no id for it`);
      const tied = await cli(ctx, ["cron", "edit", job.id, `--session-key=${MAIN_SESSION}`, "--json"], WRITE_MS);
      logOutput(ctx, tied);
      if (tied.code !== 0) throw new StepFailure(`the job ${name} could not be tied to the agent's conversation: ${lastLine(tied)}`);
      return;
    }
    // `--opt=value`: a name or a message that starts with a dash stays a value.
    const result = await cli(
      ctx,
      ["cron", "add", `--name=${name}`, ...(cron ? [`--cron=${cron}`, `--tz=${zoneOf(step, ctx)}`] : [`--every=${every}`]), `--message=${message}`, ...(deliver === "announce" ? ["--announce", `--session-key=${MAIN_SESSION}`] : ["--no-deliver"]), `--declaration-key=${scheduleKey(name)}`, ...(enabled ? [] : ["--disabled"]), "--json"],
      WRITE_MS,
    );
    logOutput(ctx, result);
    if (result.code !== 0) throw new StepFailure(`the job ${name} could not be scheduled: ${lastLine(result)}`);
  },
};
