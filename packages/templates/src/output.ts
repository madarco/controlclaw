import type { Report, StepResult } from "./runner.js";
import { summary } from "./runner.js";

const LABEL: Record<StepResult["status"], string> = { ok: "ok", changed: "changed", failed: "FAILED", "would-change": "would change", unconfirmed: "waiting" };

/** One line per step. `width` is the longest step id; null leaves the id out (`cc-ensure` has one step). */
export function stepLine(result: StepResult, width: number | null): string {
  return `${LABEL[result.status].padEnd(13)}${width === null ? "" : result.id.padEnd(width + 2)}${result.message}`;
}

/** What `cc-runbook` prints after the steps: the failed step's last log lines, what is still needed, the count. */
export function closing(report: Report, hint: { from: (step: string) => string }): string[] {
  const lines: string[] = [];
  const failed = report.mode === "run" ? report.steps.find((r) => r.status === "failed" && !r.carried && !r.optional) : undefined;
  if (failed) {
    if (failed.log.length) lines.push("", `Last lines from step "${failed.id}":`, ...failed.log.map((l) => `  ${l}`));
    lines.push("", `Stopped at step "${failed.id}". Fix it, then continue with: ${hint.from(failed.id)}`);
  }
  if (report.needs.length) lines.push("", "Still needed from a person:", ...report.needs.map((n) => `  ${n.need} (step "${n.step}")`));
  lines.push("", `${report.template}: ${summary(report)}`);
  return lines;
}

/** 0: everything holds or was applied. 1: a step failed. 2: `--check` found something to change. 130: stopped by a signal. */
export function exitCode(report: Report): number {
  if (report.interrupted) return 130;
  return report.result === "failed" ? 1 : report.result === "would-change" ? 2 : 0;
}
