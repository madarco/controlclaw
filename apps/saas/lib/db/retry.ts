/**
 * Running a statement again when Postgres gave up on it because of another transaction.
 *
 * Two SQLSTATEs mean "nothing was wrong with your statement, run it again": `40P01` (a deadlock,
 * Postgres picked this side to abort) and `40001` (a serialization failure). Both are rare and pass
 * on their own a moment later. Production, 2026-11-20: two boxes' disk reports hit a deadlock in the
 * same second (Sentry 7858671138).
 *
 * Only wrap something that can safely run twice: a single statement outside a transaction, or a
 * whole `db.transaction(...)`. A statement inside a transaction cannot be retried on its own,
 * because the transaction is already aborted.
 */

/** The SQLSTATEs worth one more try. */
const TRANSIENT_CODES = new Set(["40P01", "40001"]);

export interface TransientPgError {
  code: string;
  /** Postgres's DETAIL line. For a deadlock it names the processes and the locks they waited for. */
  detail: string | null;
}

/**
 * The Postgres error behind `error`, when it is a deadlock or a serialization failure.
 *
 * Drizzle wraps the driver's error (`DrizzleQueryError`, whose `cause` is the pg `DatabaseError`),
 * and callers may wrap it again, so the `cause` chain is walked.
 */
export function transientPgError(error: unknown): TransientPgError | null {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const { code, detail, cause } = current as { code?: unknown; detail?: unknown; cause?: unknown };
    if (typeof code === "string" && TRANSIENT_CODES.has(code)) {
      return { code, detail: typeof detail === "string" ? detail : null };
    }
    current = cause;
  }
  return null;
}

export interface RetryOptions {
  /** How many more tries after the first. Default 1. */
  retries?: number;
  /** The random wait before each retry, in ms. Default 50 to 250. */
  minDelayMs?: number;
  maxDelayMs?: number;
  /** For tests. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Runs `fn`, and runs it again after a short random wait if it failed with a deadlock or a
 * serialization failure. Any other error is thrown at once. When the retries run out, the last error
 * is thrown; the caller decides what to answer (see `transientPgError`).
 *
 * Each retry is logged with the code and Postgres's DETAIL, never the query or its parameters.
 */
export async function retryOnTransientPgError<T>(label: string, fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const retries = Math.max(0, Math.floor(Number.isFinite(options.retries) ? options.retries! : 1));
  const minDelayMs = Math.max(0, options.minDelayMs ?? 50);
  const maxDelayMs = Math.max(minDelayMs, options.maxDelayMs ?? 250);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const pg = transientPgError(error);
      if (!pg || attempt >= retries) throw error;
      console.warn(`[${label}] Postgres ${pg.code}, trying again`, { attempt: attempt + 1, detail: pg.detail });
      await sleep(minDelayMs + Math.random() * (maxDelayMs - minDelayMs));
    }
  }
}
