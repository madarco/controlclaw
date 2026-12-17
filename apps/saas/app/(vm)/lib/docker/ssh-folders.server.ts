import "server-only";
import { readdirSync, lstatSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * The folders an SSH connection to a Docker host uses (`docker-target.server.ts`): the private key,
 * the pinned host key and the ssh config, one `cc-docker-<pid>-*` folder per connection. `close`
 * removes each; these remove what a crash or a kill left (docs/features/private-cloud.md):
 *
 * - at start-up, the `cc-docker-*` folders of this OS user whose process is gone (another console
 *   process of the same user keeps its own);
 * - on exit, and on SIGTERM or SIGINT, the folders this process still has open. A kill -9 skips
 *   them; the next start-up sweeps them.
 */

/** Where the folders are made: `CC_DOCKER_SSH_DIR`, else /tmp (short, for the connection's socket path). */
export function sshFolderParent(): string {
  return process.env.CC_DOCKER_SSH_DIR?.trim() || "/tmp";
}

const open = new Set<string>();
let exitHook = false;

function removeOpen(): void {
  for (const d of open) rmSync(d, { recursive: true, force: true });
  open.clear();
}

export function keepSshFolder(dir: string): void {
  open.add(dir);
  if (exitHook) return;
  exitHook = true;
  // `exit` runs synchronous code only, which is what rmSync is.
  process.once("exit", removeOpen);
  // A signal ends the process without `exit` unless something handles it. When nothing else does,
  // clean up and raise it again, so the process still ends as it would have. When the server has
  // its own handler (which calls process.exit), the `exit` hook above runs.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    if (process.listenerCount(signal) > 0) continue;
    process.once(signal, () => {
      removeOpen();
      process.kill(process.pid, signal);
    });
  }
}

export function forgetSshFolder(dir: string): void {
  open.delete(dir);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, as another user's process.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Removes the `cc-docker-*` folders of this OS user whose process is gone. */
export function sweepSshFolders(parent = sshFolderParent()): number {
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.startsWith("cc-docker-")) continue;
    const dir = join(parent, name);
    if (open.has(dir)) continue;
    // `cc-docker-<pid>-…`: kept while that process lives. A folder without a pid is an old one.
    const pid = Number(/^cc-docker-(\d+)-/.exec(name)?.[1] ?? NaN);
    if (Number.isInteger(pid) && pid > 0 && alive(pid)) continue;
    try {
      const st = lstatSync(dir);
      // Never through a link, and never another user's folder.
      if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== uid) continue;
      rmSync(dir, { recursive: true, force: true });
      removed++;
    } catch {
      // Gone already, or not ours to read.
    }
  }
  return removed;
}
