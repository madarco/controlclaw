import { stopRunning } from "./exec.js";
import type { RunOptions } from "./runner.js";

/** The runner changes the box user's files and OpenClaw; as root it would leave root-owned files there. */
export function refusesRoot(err: (line: string) => void): boolean {
  if (process.getuid?.() !== 0) return false;
  err("This does not run as root. Run it as the agent's user (controlclaw).");
  return true;
}

/**
 * What a run does when it is told to stop (Ctrl-C, a closed SSH session, a service stop): the
 * commands it started are stopped with everything they started, the step in flight is recorded as
 * failed, and the state file is written before the runner exits.
 */
export function watchSignals(): Pick<RunOptions, "interrupted"> & { done: () => void } {
  let signal: string | null = null;
  const handlers = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((name) => {
    const handler = () => {
      signal = name;
      stopRunning();
    };
    process.on(name, handler);
    return [name, handler] as const;
  });
  return { interrupted: () => signal, done: () => handlers.forEach(([name, handler]) => process.off(name, handler)) };
}

/** An error no kind expected: said on stderr without its text, which may hold a path or a value. */
export function unexpected(err: (line: string) => void): RunOptions["onUnexpected"] {
  return (step, error) => {
    err(`step "${step}" stopped with an unexpected error (${error instanceof Error ? error.name : "error"}). Set CC_DEBUG=1 to see it.`);
    if (process.env.CC_DEBUG === "1") console.error(error);
  };
}
