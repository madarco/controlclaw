/**
 * PGlite: Postgres compiled to WebAssembly, running inside this Node process, data in a folder.
 *
 * Chosen with `DB_DRIVER=pglite` and `PGLITE_DIR=<folder>` (`lib/db/index.ts`). Off by default: on
 * Vercel and with `POSTGRES_URL` nothing changes. It is for the self-hosted console, which runs as
 * one Node process. Findings: docs/plans/oss-fleet-pglite-findings.md.
 *
 * - One connection. Its `transaction()` holds a lock for the whole transaction, so a query from
 *   another request waits for the commit instead of running inside it.
 * - One process per folder. PGlite takes no lock on the folder: a second process that opens it
 *   writes over the first one's pages, and committed rows are lost without an error. So this takes
 *   one (`<folder>.lock`) and refuses a second process (`takeFolderLock`).
 * - Opened on the first query, not when this module loads, and never during `next build`. Next
 *   loads server modules in worker processes as well as the server: 7 during `next build`, and
 *   short-lived `jest-worker` children during `next dev`. Some of them query (the /pricing
 *   prerender, the MCP OAuth start-up), and both carry on when the query fails.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { envMs } from "./env-ms";
import type { PGlite, Results, Transaction } from "@electric-sql/pglite";
import type { PgliteDatabase } from "drizzle-orm/pglite";
import * as schema from "./schema";

/**
 * Both packages are loaded with Node's own `require` at run time (they ship CommonJS builds), not
 * through the bundler: PGlite reads its WebAssembly and data files from its package folder, and a
 * static import would put 27 MB into every Vercel function that touches the database.
 */
function load() {
  return {
    PGlite: (require(/* turbopackIgnore: true */ "@electric-sql/pglite") as typeof import("@electric-sql/pglite")).PGlite,
    drizzle: (require(/* turbopackIgnore: true */ "drizzle-orm/pglite") as typeof import("drizzle-orm/pglite")).drizzle,
  };
}

/**
 * `<folder>.lock` beside the folder, holding the pid of the process that has it open. A lock whose
 * process is gone (after a crash or `kill -9`) is taken over. Beside the folder rather than in it,
 * so a copy or a `dumpDataDir` of the folder does not carry it. One machine only, which is what a
 * folder on a local volume is.
 */
export function takeFolderLock(dataDir: string): () => void {
  if (dataDir.startsWith("memory://")) return () => {};
  const file = `${dataDir.replace(/\/+$/, "")}.lock`;
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx" });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 2) throw error;
      const holder = Number(readFileSync(file, "utf8"));
      if (holder && holder !== process.pid && processAlive(holder)) {
        throw new Error(
          `The console's database (${dataDir}) is in use by process ${holder}, most likely the running console. ` +
            "Stop the console, run this command again, then start the console. " +
            "Two processes on one PGlite folder lose data without an error, so this one does not open it.",
        );
      }
      unlinkSync(file);
    }
  }
  return () => {
    try {
      if (Number(readFileSync(file, "utf8")) === process.pid) unlinkSync(file);
    } catch {
      // Already gone.
    }
  };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Set while a `db.transaction` callback runs. On Postgres, code inside a transaction that queries
 * through `db` instead of `tx` takes a second pooled connection. PGlite has one, held by the
 * transaction, so that query waits for a commit that never comes, and every later request waits
 * behind it. The client below turns that hang into this error.
 *
 * The store is an object whose `active` goes false when the transaction ends: work started inside
 * the callback but run after the commit (a timer, an un-awaited promise) inherits the store, and
 * may query then, as it could on Postgres.
 */
const inTransaction = new AsyncLocalStorage<{ active: boolean }>();
const insideTransaction = () => inTransaction.getStore()?.active === true;

export class NestedQueryError extends Error {
  constructor() {
    super(
      "PGlite: a query through `db` inside db.transaction() would wait forever on the one connection " +
        "the transaction holds. Use the transaction's `tx`, or move the query out of the transaction.",
    );
  }
}

/**
 * What drizzle's PGlite session calls on its client: `query` and `transaction`.
 *
 * `PGLITE_IDLE_CLOSE_MS` closes PGlite after that long with nothing running, and the next query
 * opens it again, like pg's `idleTimeoutMillis`. PGlite keeps a timer of its own alive while open,
 * so a script or a test that never calls `pool.end()` would otherwise never exit. The test runner
 * sets it; the server leaves it unset.
 */
class LazyClient {
  #client: PGlite | undefined;
  #busy = 0;
  #closing: Promise<void> | undefined;
  #idleTimer: NodeJS.Timeout | undefined;
  #ended = false;
  #unlock: (() => void) | undefined;

  constructor(
    private readonly dataDir: string,
    private readonly open: (dataDir: string) => PGlite,
    /** The path PGLITE_DIR gave, when it is a link to `dataDir`: its lock is taken too (`createPglite`). */
    private readonly linkDir?: string,
  ) {}

  private get client(): PGlite {
    if (process.env.NEXT_PHASE === "phase-production-build") {
      throw new Error("PGlite is not opened during next build: build workers are separate processes");
    }
    if (!this.#client) {
      const unlockReal = takeFolderLock(this.dataDir);
      let unlockLink: () => void = () => {};
      try {
        if (this.linkDir) unlockLink = takeFolderLock(this.linkDir);
      } catch (error) {
        unlockReal();
        throw error;
      }
      this.#unlock = () => {
        unlockLink();
        unlockReal();
      };
      process.once("exit", this.#unlock);
      try {
        this.#client = this.open(this.dataDir);
      } catch (error) {
        this.#unlock();
        throw error;
      }
    }
    return this.#client;
  }

  private async run<T>(op: (client: PGlite) => Promise<T>): Promise<T> {
    if (insideTransaction()) throw new NestedQueryError();
    // As pg's pool after `end()`: an idle close reopens on the next query, an end does not.
    if (this.#ended) throw new Error("Cannot use a pool after calling end on the pool");
    this.#busy++;
    clearTimeout(this.#idleTimer);
    try {
      await this.#closing;
      return await op(this.client);
    } finally {
      if (--this.#busy === 0) this.armIdleClose();
    }
  }

  private armIdleClose(): void {
    const ms = envMs("PGLITE_IDLE_CLOSE_MS", 0);
    if (!ms) return;
    this.#idleTimer = setTimeout(() => {
      if (this.#busy) return;
      void this.close();
    }, ms).unref();
  }

  query = ((...args: Parameters<PGlite["query"]>) => this.run((c) => c.query(...args))) as PGlite["query"];

  exec = ((...args: Parameters<PGlite["exec"]>) => this.run((c) => c.exec(...args))) as PGlite["exec"];

  /**
   * Runs `op` on the open PGlite instance, for what drizzle cannot do: the nightly backup holds
   * PGlite's own transaction lock while it copies the folder (`pglite.cron.ts`). Opens the folder if
   * it is not open yet, and keeps an idle close from closing it while `op` runs.
   */
  withClient = <T>(op: (client: PGlite) => Promise<T>): Promise<T> => this.run(op);

  transaction = <T>(callback: (tx: Transaction) => Promise<T>): Promise<T> => {
    // Where it was started, for the warning below. Taken before the first await, while the
    // caller is still on the stack.
    const from = new Error().stack
      ?.split("\n")
      .slice(2)
      .filter((line) => !line.includes("node_modules"))
      .slice(0, 3)
      .join("\n");
    return this.run((c) =>
      c.transaction(async (tx) => {
        const started = performance.now();
        const store = { active: true };
        try {
          return await inTransaction.run(store, () => callback(tx));
        } finally {
          store.active = false;
          warnIfSlow(performance.now() - started, from);
        }
      }),
    );
  };

  end(): Promise<void> {
    this.#ended = true;
    return this.close();
  }

  close(): Promise<void> {
    clearTimeout(this.#idleTimer);
    const client = this.#client;
    this.#client = undefined;
    const unlock = this.#unlock;
    this.#unlock = undefined;
    if (unlock) process.off("exit", unlock);
    if (client && !client.closed) {
      this.#closing = client.close().finally(() => {
        this.#closing = undefined;
        unlock?.();
      });
    } else unlock?.();
    return this.#closing ?? Promise.resolve();
  }
}

/**
 * Every other query waits while a transaction holds the one connection, so a long one stalls the
 * whole console. Logged with where it started; `PGLITE_SLOW_TX_MS` sets the threshold (default
 * 1000, 0 turns it off).
 */
function warnIfSlow(ms: number, from: string | undefined): void {
  const limit = envMs("PGLITE_SLOW_TX_MS", 1000);
  if (limit > 0 && ms >= limit) console.warn(`[pglite] a transaction held the connection for ${Math.round(ms)} ms\n${from ?? ""}`);
}

/**
 * pg sends a query with no parameters over the simple protocol, which runs several statements;
 * PGlite's `query` takes one statement, its `exec` several. Shaped as pg answers: one result for one
 * statement, an array of results for several.
 */
async function simpleQuery(results: ReturnType<PGlite["exec"]>): Promise<PoolResult> {
  const all = await results;
  return all.length === 1 ? all[0] : all.length ? all : { rows: [], fields: [], affectedRows: 0 };
}

/** What `pool.query` and a `connect()` client's `query` answer: one result, or one per statement. */
type PoolResult = Results | Results[];

/**
 * The subset of `pg.Pool` that code outside `lib/db` calls on `pool`: `query` (`testDb`), `end`
 * (tests and scripts), `on` (`logPoolErrors`) and `connect` (one test that runs its own
 * `BEGIN … ROLLBACK`). `connect` holds PGlite's transaction lock until `release` (or its timeout),
 * so other queries wait instead of joining that block.
 */
export class PglitePool {
  constructor(readonly client: LazyClient) {}

  query(text: string, params?: unknown[]): Promise<PoolResult> {
    return params?.length ? this.client.query(text, params) : simpleQuery(this.client.exec(text));
  }

  /**
   * Holds the one connection until `release()`, as a pg pool client holds one of many. A client
   * that is never released would stop the whole console, so after `PGLITE_CONNECT_TIMEOUT_MS`
   * (default 60 s) the block is rolled back, the connection freed, and the client refuses further
   * queries. On pg a missed release only leaks one connection.
   */
  async connect() {
    const from = new Error().stack?.split("\n").slice(2, 5).join("\n");
    const limit = envMs("PGLITE_CONNECT_TIMEOUT_MS", 60_000);
    let release!: () => void;
    let timedOut = false;
    let resolved = false;
    const inFlight = new Set<Promise<unknown>>();
    const released = new Promise<void>((resolve) => (release = resolve));
    return new Promise<{ query: PglitePool["query"]; release: () => void }>((resolve, reject) => {
      this.client
        .transaction(async (tx) => {
          const timer =
            limit > 0
              ? setTimeout(() => {
                  timedOut = true;
                  console.error(`[pglite] a pool.connect() client was not released after ${limit} ms; rolled back and freed\n${from ?? ""}`);
                  release();
                }, limit).unref()
              : undefined;
          const query: PglitePool["query"] = (text, params) => {
            if (timedOut) return Promise.reject(new Error(`PGlite: this pool client timed out after ${limit} ms and was released`));
            const running: Promise<PoolResult> = params?.length ? tx.query(text, params) : simpleQuery(tx.exec(text));
            inFlight.add(running);
            void running.finally(() => inFlight.delete(running)).catch(() => {});
            return running;
          };
          resolved = true;
          resolve({
            query,
            release: () => {
              clearTimeout(timer);
              release();
            },
          });
          await released;
          // Queries still running finish (or fail) before the block ends.
          await Promise.allSettled([...inFlight]);
          // Rolls back what the caller left open; after its own COMMIT or ROLLBACK this is a no-op.
          await tx.query("ROLLBACK").catch(() => {});
        })
        .catch((error: unknown) => {
          // Before the client was handed out, the caller gets the error; after, nobody is waiting.
          if (!resolved) reject(error);
          else console.error("[pglite] a pool.connect() block failed after the client was handed out", error);
        });
    });
  }

  on(): this {
    return this;
  }

  end(): Promise<void> {
    return this.client.end();
  }
}

/**
 * The folder PGlite opens: a link resolved to the folder it points at. PGlite (0.5.17) fails with a
 * bare `ErrnoError 44` on a data folder that is itself a link, though a link higher up the path
 * works. Resolved before the lock, so a console started through the link and one started on the
 * real path take the same lock. A folder that does not exist yet, or `memory://`, is used as given.
 */
export function resolveDataDir(dataDir: string): string {
  if (dataDir.startsWith("memory://")) return dataDir;
  try {
    return realpathSync(dataDir);
  } catch {
    return dataDir;
  }
}

export function createPglite(dataDir: string | undefined) {
  if (!dataDir) throw new Error("DB_DRIVER=pglite needs PGLITE_DIR, the folder that holds the data");
  const { PGlite, drizzle } = load();
  const real = resolveDataDir(dataDir);
  // Through a link, the lock is taken beside the real folder and beside the link: code from before
  // links were resolved took it beside the link only, and the two must still see each other.
  const client = new LazyClient(real, (dir) => new PGlite(dir), real === dataDir.replace(/\/+$/, "") ? undefined : dataDir);
  // drizzle calls only `query` and `transaction` on the client, so the lazy one stands in for PGlite.
  const db = drizzle(client as unknown as PGlite, { schema, casing: "snake_case" }) as PgliteDatabase<typeof schema>;
  return { db, pool: new PglitePool(client), client };
}
