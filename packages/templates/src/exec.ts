import { spawn } from "node:child_process";
import { EXIT_INTERRUPTED, EXIT_NOT_FOUND, EXIT_TIMEOUT, type Exec } from "./kinds/types.js";

const MAX_OUTPUT = 8 * 1024 * 1024;
/** The process groups of the commands running now, so a signal to the runner can stop them. */
const running = new Set<number>();
let interrupted = false;

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}

/**
 * Stops every command the runner started, and whatever they started. The commands have their own
 * process groups (see `exec`), so Ctrl-C or a dropped SSH session reaches only the runner: it calls
 * this, and the step in flight answers as interrupted.
 */
export function stopRunning(): void {
  interrupted = true;
  for (const pid of running) killGroup(pid);
}

/**
 * Runs a command as the box user and never throws: a failure is an exit code and what it printed.
 *
 * The command gets its own process group, and a timeout kills the whole group and answers at once.
 * Killing only the command would leave what it started (npm under a script, say) running, and
 * waiting for the pipes to close would wait for that too.
 */
export const exec: Exec = (file, args, options = {}) =>
  new Promise((resolve) => {
    if (interrupted) return resolve({ code: EXIT_INTERRUPTED, stdout: "", stderr: "interrupted" });
    const timeoutMs = options.timeoutMs ?? 120_000;
    const child = spawn(file, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: ["pipe", "pipe", "pipe"], detached: true });
    const pid = child.pid;
    if (pid) running.add(pid);
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (code: number, extra = "") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (pid) running.delete(pid);
      resolve(interrupted ? { code: EXIT_INTERRUPTED, stdout, stderr: `${stderr}\ninterrupted` } : { code, stdout, stderr: `${stderr}${extra}` });
    };
    const timer = setTimeout(() => {
      if (pid) killGroup(pid);
      else child.kill("SIGKILL");
      finish(EXIT_TIMEOUT, `\ntimed out after ${Math.round(timeoutMs / 1000)} s`);
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => void (stdout.length < MAX_OUTPUT && (stdout += chunk.toString())));
    child.stderr.on("data", (chunk: Buffer) => void (stderr.length < MAX_OUTPUT && (stderr += chunk.toString())));
    // A child that exits before it reads leaves this write with no pipe.
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.stdin ?? "");
    child.on("error", (error) => {
      if (!stderr) stderr = (error as NodeJS.ErrnoException).code === "ENOENT" ? `${file} was not found` : `${file} could not be started`;
      finish(EXIT_NOT_FOUND);
    });
    // A command killed by a signal has no exit code; it did not answer.
    child.on("close", (code, signal) => finish(code ?? (signal ? EXIT_INTERRUPTED : 1)));
  });
