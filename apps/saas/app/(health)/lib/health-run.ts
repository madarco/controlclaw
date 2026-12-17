import { HEALTH_STEP_NEEDS, HEALTH_STEP_TITLES, type HealthStepId, type HealthStepResult } from "./health.schema";

/**
 * The order the Check runs its steps in, and what it does between them. One function for the
 * console's dialog (which calls the RPC once per step from the browser) and the system admin
 * panel (which runs the whole list on the server), so both skip and wait by the same rules.
 */

/** A step that has not answered yet, or its result. */
export type HealthStepRow = { step: HealthStepId; state: "waiting" | "running" } | HealthStepResult;

/** How often a `pending` step is asked again. */
export const HEALTH_POLL_MS = 2_000;
/** How long the firewall step waits for its answer before it gives up. */
export const HEALTH_FIREWALL_WAIT_MS = 45_000;

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function runHealthSteps(opts: {
  steps: readonly HealthStepId[];
  /** Runs one step. A throw becomes "This step could not run". */
  call: (input: { step: HealthStepId; commandId?: string }) => Promise<HealthStepResult>;
  /** Called with every change of a row, so a list can fill in as answers come back. */
  onRow?: (row: HealthStepRow) => void;
  /** True once nobody wants the answer any more (the dialog was closed). */
  cancelled?: () => boolean;
  /** Steps that are not run at all, with the sentence shown in their place. */
  leaveOut?: Partial<Record<HealthStepId, string>>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<HealthStepResult[]> {
  const cancelled = opts.cancelled ?? (() => false);
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const results = new Map<HealthStepId, HealthStepResult>();
  const put = (row: HealthStepRow) => {
    if (!cancelled()) opts.onRow?.(row);
  };
  const skipped = (step: HealthStepId, detail: string): HealthStepResult => ({ step, status: "skipped", title: HEALTH_STEP_TITLES[step], detail, fixes: [] });

  for (const step of opts.steps) {
    if (cancelled()) break;
    const leftOut = opts.leaveOut?.[step];
    const need = HEALTH_STEP_NEEDS[step];
    const blocker = need ? results.get(need) : undefined;
    let r: HealthStepResult;
    if (leftOut) {
      r = skipped(step, leftOut);
    } else if (blocker && (blocker.status === "fail" || blocker.status === "skipped")) {
      r = skipped(step, `Skipped because “${HEALTH_STEP_TITLES[need!]}” did not pass.`);
    } else {
      put({ step, state: "running" });
      try {
        r = await opts.call({ step });
        const began = now();
        while (r.status === "pending" && r.commandId && !cancelled()) {
          if (now() - began > HEALTH_FIREWALL_WAIT_MS) {
            r = { ...r, status: "fail", detail: "The firewall didn’t answer the check.", fixes: [{ kind: "firewall-logs" }, { kind: "firewall-page" }] };
            break;
          }
          put(r);
          await sleep(HEALTH_POLL_MS);
          r = await opts.call({ step, commandId: r.commandId });
        }
      } catch {
        r = skipped(step, "This step couldn’t run. Try again.");
      }
    }
    results.set(step, r);
    put(r);
  }
  return [...results.values()];
}
