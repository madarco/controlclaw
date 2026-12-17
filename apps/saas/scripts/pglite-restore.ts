/**
 * `pnpm db:restore <backup.tar.gz> <folder>`: restores a PGlite backup into a new, empty folder.
 *
 * A backup is what the nightly `pglite-backup` job writes (`lib/db/pglite.cron.ts`): a gzipped tar
 * of the database folder. This unpacks it (`tar -xzf`), opens it with PGlite (Postgres replays the
 * WAL in it), and prints a few row counts to check it.
 *
 * It refuses a folder that is not empty, so it can never write over a database, and a folder a
 * running console holds (`<folder>.lock`). To bring a console back on the restored folder, stop the
 * console and point `PGLITE_DIR` at the new folder (apps/saas/docs/pglite-backups.md).
 */
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { resolveDataDir, takeFolderLock } from "../lib/db/pglite";
import { unpackBackup } from "../lib/db/pglite-backup";

function usage(message?: string): never {
  if (message) console.error(message);
  console.error("Usage: pnpm db:restore <backup.tar.gz> <new empty folder>");
  process.exit(2);
}

async function main(): Promise<void> {
  const [backupArg, folderArg] = process.argv.slice(2);
  if (!backupArg || !folderArg) usage();
  const backup = resolve(backupArg);
  // A link is followed, as the console does, so the lock checked is the one a console takes.
  const folder = resolveDataDir(resolve(folderArg).replace(/\/+$/, ""));
  if (!existsSync(backup)) usage(`No backup at ${backup}`);

  // The lock first: a running console's folder is refused with a message that says so.
  const unlock = takeFolderLock(folder);
  const existed = existsSync(folder);
  // An ext4 mount point holds `lost+found` and nothing else: that counts as empty.
  const keepOnClear = new Set(["lost+found"]);
  if (existed && readdirSync(folder).some((entry) => !keepOnClear.has(entry))) {
    unlock();
    usage(
      `${folder} is not empty. Restore into a new folder, then stop the console and point PGLITE_DIR at it. ` +
        "This command never writes over a database.",
    );
  }

  const started = performance.now();
  let pg: PGlite | undefined;
  try {
    try {
      mkdirSync(folder, { recursive: true });
      // A folder that is a link is unpacked into the folder it points at: PGlite cannot open a link.
      const real = resolveDataDir(folder);
      await unpackBackup(backup, real);
      pg = await PGlite.create(real);
    } catch (error) {
      await pg?.close().catch(() => {});
      // The folder was new or empty, so nothing of anyone's is lost by clearing it. One that existed
      // (a mount point, say) is emptied and kept, with its owner, its mode and its `lost+found`.
      if (existed) for (const entry of readdirSync(folder)) if (!keepOnClear.has(entry)) rmSync(join(folder, entry), { recursive: true, force: true });
      if (!existed) rmSync(folder, { recursive: true, force: true });
      console.error(`The restore failed and ${folder} was ${existed ? "emptied" : "removed"}:`, error instanceof Error ? error.message : error);
      process.exitCode = 1;
      return;
    }
    // It opened, so it is a database: a count that fails below does not undo the restore.
    try {
      const count = async (q: string) => (await pg!.query<{ n: number }>(q)).rows[0]?.n;
      const migrations = await count("select count(*)::int as n from drizzle.__drizzle_migrations");
      const users = await count('select count(*)::int as n from "user"');
      const orgs = await count("select count(*)::int as n from organization");
      console.info(
        `Restored ${backup} into ${folder} in ${Math.round(performance.now() - started)} ms: ` +
          `${migrations} migrations, ${users} users, ${orgs} organizations.`,
      );
    } catch (error) {
      console.warn(
        `Restored ${backup} into ${folder}, and it opens, but the check query failed (${error instanceof Error ? error.message : error}). ` +
          "Look at it before you use it.",
      );
    }
    console.info(`To use it: stop the console, set PGLITE_DIR=${folder}, start the console.`);
  } finally {
    await pg?.close().catch(() => {});
    unlock();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
