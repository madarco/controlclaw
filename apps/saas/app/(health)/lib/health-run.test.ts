/**
 * Unit tests for the order the Check runs in: which steps are skipped, how the firewall step is
 * waited for, and what a caller that leaves a step out gets.
 * Run: npx tsx "app/(health)/lib/health-run.test.ts"
 */
import assert from "node:assert/strict";
import { HEALTH_STEPS, HEALTH_STEP_TITLES, type HealthStepId, type HealthStepResult } from "./health.schema";
import { HEALTH_FIREWALL_WAIT_MS, HEALTH_POLL_MS, runHealthSteps, type HealthStepRow } from "./health-run";

let fails = 0;
const t = async (name: string, fn: () => Promise<void>) => {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
};

const res = (step: HealthStepId, status: HealthStepResult["status"], extra: Partial<HealthStepResult> = {}): HealthStepResult => ({ step, status, title: HEALTH_STEP_TITLES[step], detail: null, fixes: [], ...extra });
const statuses = (rows: HealthStepResult[]) => Object.fromEntries(rows.map((r) => [r.step, r.status]));

async function main() {
  await t("every step runs, in order, when everything passes", async () => {
    const called: HealthStepId[] = [];
    const rows = await runHealthSteps({
      steps: HEALTH_STEPS,
      call: async ({ step }) => {
        called.push(step);
        return res(step, "ok");
      },
    });
    assert.deepEqual(called, [...HEALTH_STEPS]);
    assert.ok(rows.every((r) => r.status === "ok"));
  });

  await t("a step whose prerequisite failed is skipped, says which one, and is never called", async () => {
    const called: HealthStepId[] = [];
    const rows = await runHealthSteps({
      steps: HEALTH_STEPS,
      call: async ({ step }) => {
        called.push(step);
        return res(step, step === "console-agent" ? "fail" : "ok");
      },
    });
    const by = statuses(rows);
    assert.equal(by["console-agent"], "fail");
    for (const s of ["openclaw", "patches", "model", "channels", "system", "update", "network"] as const) assert.equal(by[s], "skipped", s);
    assert.deepEqual(called, ["firewall", "firewall-agent", "console-agent"]);
    assert.match(rows.find((r) => r.step === "openclaw")!.detail!, /Agent’s management service answers/);
    // `model` needs `openclaw`, which was itself skipped.
    assert.match(rows.find((r) => r.step === "model")!.detail!, /OpenClaw is running/);
  });

  await t("a warning does not block the steps after it", async () => {
    const rows = await runHealthSteps({ steps: HEALTH_STEPS, call: async ({ step }) => res(step, step === "console-agent" ? "warn" : "ok") });
    assert.equal(statuses(rows).openclaw, "ok");
  });

  await t("a pending firewall step is asked again with its command id until it answers", async () => {
    const asked: (string | undefined)[] = [];
    let slept = 0;
    const seen: HealthStepRow[] = [];
    const rows = await runHealthSteps({
      steps: ["firewall", "firewall-agent"],
      sleep: async (ms) => {
        slept += ms;
      },
      onRow: (r) => seen.push(r),
      call: async ({ step, commandId }) => {
        if (step !== "firewall-agent") return res(step, "ok");
        asked.push(commandId);
        return asked.length < 3 ? res(step, "pending", { commandId: "cmd-1" }) : res(step, "ok");
      },
    });
    assert.deepEqual(asked, [undefined, "cmd-1", "cmd-1"]);
    assert.equal(slept, 2 * HEALTH_POLL_MS);
    assert.equal(statuses(rows)["firewall-agent"], "ok");
    assert.ok(seen.some((r) => "status" in r && r.status === "pending"), "the list shows it waiting");
  });

  await t("a firewall that never answers is a failed step after the wait", async () => {
    let clock = 0;
    const rows = await runHealthSteps({
      steps: ["firewall", "firewall-agent"],
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      call: async ({ step }) => (step === "firewall-agent" ? res(step, "pending", { commandId: "cmd-1" }) : res(step, "ok")),
    });
    const r = rows.find((x) => x.step === "firewall-agent")!;
    assert.equal(r.status, "fail");
    assert.equal(r.detail, "The firewall didn’t answer the check.");
    assert.ok(clock > HEALTH_FIREWALL_WAIT_MS && clock <= HEALTH_FIREWALL_WAIT_MS + 2 * HEALTH_POLL_MS);
  });

  await t("a step that throws is 'could not run', and the run goes on", async () => {
    const rows = await runHealthSteps({
      steps: ["firewall", "firewall-agent"],
      call: async ({ step }) => {
        if (step === "firewall") throw new Error("boom");
        return res(step, "ok");
      },
    });
    assert.equal(rows[0]!.status, "skipped");
    assert.equal(rows[0]!.detail, "This step couldn’t run. Try again.");
    // `firewall-agent` needs `firewall`, which did not pass.
    assert.equal(rows[1]!.status, "skipped");
  });

  await t("a step left out is never called and shows the caller's sentence", async () => {
    const called: HealthStepId[] = [];
    const rows = await runHealthSteps({
      steps: HEALTH_STEPS,
      leaveOut: { model: "Not run here." },
      call: async ({ step }) => {
        called.push(step);
        return res(step, "ok");
      },
    });
    assert.ok(!called.includes("model"));
    const model = rows.find((r) => r.step === "model")!;
    assert.deepEqual([model.status, model.detail], ["skipped", "Not run here."]);
    assert.equal(rows.length, HEALTH_STEPS.length);
    assert.equal(statuses(rows).channels, "ok", "and nothing after it is held back");
  });

  await t("a cancelled run stops calling and stops reporting rows", async () => {
    let cancelled = false;
    const called: HealthStepId[] = [];
    const seen: HealthStepRow[] = [];
    await runHealthSteps({
      steps: HEALTH_STEPS,
      cancelled: () => cancelled,
      onRow: (r) => seen.push(r),
      call: async ({ step }) => {
        called.push(step);
        if (step === "firewall-agent") cancelled = true;
        return res(step, "ok");
      },
    });
    assert.deepEqual(called, ["firewall", "firewall-agent"]);
    assert.ok(!seen.some((r) => r.step === "console-agent"));
  });

  console.log(fails === 0 ? "\nAll health run tests passed" : `\n${fails} test(s) failed`);
  process.exit(fails === 0 ? 0 : 1);
}

void main();
