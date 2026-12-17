import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { exec, stopRunning } from "./exec.js";
import { loadTemplate } from "./load.js";
import { exitCode } from "./output.js";
import { readState, runTemplate } from "./runner.js";
import { fakeOpenclaw, folder, testRun } from "./testing.js";

/** In a file of its own: a stop request ends every command of the process that asked for it. */

const template = (root: string, steps: string) => {
  writeFileSync(join(root, "t/template.yaml"), `name: t\nsteps:\n${steps}`);
  return loadTemplate(join(root, "t"));
};
const setup = (files: Record<string, string> = {}) => {
  const root = folder({ "t/template.yaml": "", "home/workspace/.keep": "", ...files });
  return { root, ...testRun(root, fakeOpenclaw()) };
};

test("signals: a stop request kills what the command started and the step answers as interrupted", async () => {
  const s = setup({ "t/a.sh": 'sleep 30 & echo $! > "$CC_WORKSPACE/pid"; wait', "t/v.sh": "exit 1" });
  let signal: string | null = null;
  setTimeout(() => {
    signal = "SIGINT";
    stopRunning();
  }, 400);
  const started = Date.now();
  const report = await runTemplate(template(s.root, "  - id: a\n    run: { apply: a.sh, verify: v.sh }\n    restart: openclaw\n  - id: b\n    file: { path: b, from: v.sh }"), { ...s.options, mode: "run", interrupted: () => signal });
  assert.ok(Date.now() - started < 5000);
  assert.deepEqual(report.steps.map((r) => [r.id, r.status, r.message]), [["a", "failed", "stopped by SIGINT before the step finished"]]);
  assert.deepEqual([report.interrupted, exitCode(report), report.restart], ["SIGINT", 130, "pending"]);
  // The state file is written, so the next run knows where this one stopped.
  assert.equal(readState(s.options.stateDir as string, "t")?.interrupted, "SIGINT");
  const pid = Number(readFileSync(join(s.root, "home/workspace/pid"), "utf8"));
  await new Promise((r) => setTimeout(r, 100));
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test("exec: a command that is not there, and one killed by a signal, did not answer", async () => {
  // Runs in its own process: `stopRunning` above set this one to interrupted.
  const probe = await import("node:child_process").then(({ spawnSync }) =>
    spawnSync(process.execPath, ["--import", "tsx", "-e", 'import("./src/exec.ts").then(async ({ exec }) => console.log(JSON.stringify([(await exec("/no/such/command", [])).code, (await exec("/bin/sh", ["-c", "kill -9 $$"])).code])))'], { cwd: join(import.meta.dirname, ".."), encoding: "utf8" }),
  );
  assert.deepEqual(JSON.parse(probe.stdout.trim() || "null"), [127, 130], probe.stderr);
  assert.equal((await exec("/bin/true", [])).code, 130);
});

