/**
 * How the Agents page treats a list read that failed.
 *
 * Destroying the last agent tears the organization's firewall down with it, and the read can fail
 * once while that happens. That is an expected transitional state, not news: the list on screen is
 * left alone, the read is tried again, and only a second failure in a row is worth interrupting
 * somebody with.
 */
export type ListReadOutcome = {
  /** Failures in a row, including this read. Zero after a read that worked. */
  failures: number;
  /** Whether this failure is worth a toast. */
  announce: boolean;
};

export function foldListRead(previousFailures: number, ok: boolean): ListReadOutcome {
  if (ok) return { failures: 0, announce: false };
  const failures = previousFailures + 1;
  return { failures, announce: failures > 1 };
}
