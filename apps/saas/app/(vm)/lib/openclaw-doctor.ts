import type { VmStopReason } from "@/lib/db/schema/vm";

/**
 * Run OpenClaw doctor (docs/features/agent-doctor.md, "Run OpenClaw doctor"): the shapes the Doctor
 * tab and the MCP tools read. No server imports: the client bundles this.
 */

/** The box reports this once its vm-agent has `POST /openclaw/doctor` (a Rust release). */
export const OPENCLAW_DOCTOR_FEATURE = "openclaw_doctor";

/** The longest a run takes on the box (`timeout 900`), and a minute to stop and start OpenClaw. */
export const OPENCLAW_DOCTOR_MAX_MS = 16 * 60_000;

/** One run, as the box keeps it (`openclaw_doctor.rs`). The output is masked on the box and cut to its end. */
export type OpenClawDoctorRun = {
  phase: "running" | "done" | "failed";
  startedAt: string;
  endedAt: string | null;
  /** Doctor itself exited 0. */
  ok: boolean | null;
  /** OpenClaw was started again afterwards. */
  started: boolean | null;
  error: string | null;
  output: string;
  /**
   * Doctor ends by restarting the gateway itself, which it cannot do for a system unit
   * ("gateway-restoration failed … system-scope unit", OpenClaw 2026.9), so it exits 1 on a
   * ControlClaw agent even when the rest went well. Set when that is in the output and OpenClaw was
   * started again; the result stays the box's own, since the output may hold other failures.
   */
  ownRestartFailed?: boolean;
};

/** The words OpenClaw prints when its own restart of a system-unit gateway fails (seen on 2026.9.37). */
const OWN_RESTART_FAILED = /gateway-restoration failed[\s\S]*system-scope unit/i;

/** `ownRestartFailed`: exit 1 with that restart failure in the output, and OpenClaw running again. */
export function ownRestartFailed(run: Pick<OpenClawDoctorRun, "phase" | "ok" | "started" | "output">): boolean {
  return run.phase === "failed" && run.ok === false && run.started === true && OWN_RESTART_FAILED.test(run.output);
}

export type OpenClawDoctorView = {
  /** Whether it can be run now; when not, `unavailable` says why. */
  available: boolean;
  unavailable: string | null;
  /** The last run on this agent, or null when there was none (or the agent did not answer). */
  run: OpenClawDoctorRun | null;
};

/** Why it cannot run, from what the console knows without asking the box; null when it can. */
export function doctorUnavailable(row: { status: string; software?: { features?: string[] | null } | null }): string | null {
  if (row.status !== "running") return "The agent's server is not running. Start it first.";
  if (!row.software?.features?.includes(OPENCLAW_DOCTOR_FEATURE)) return "This agent's software is too old to run OpenClaw doctor. It comes with the next agent update.";
  return null;
}

/**
 * A stop reason that still holds. An OpenClaw doctor run notes one when it starts and clears it when
 * someone reads the result; one nobody read is over after `OPENCLAW_DOCTOR_MAX_MS` all the same.
 */
export function liveStopReason(r: VmStopReason | null | undefined, now: Date = new Date()): VmStopReason | null {
  if (!r) return null;
  if (r.kind === "doctor" && now.getTime() - Date.parse(r.at) > OPENCLAW_DOCTOR_MAX_MS) return null;
  return r;
}
