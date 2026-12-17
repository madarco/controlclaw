/**
 * A PGlite data folder reached through a link (`PGLITE_DIR` is a link, as with some volume setups):
 * the driver opens the folder it points at (PGlite alone fails with `ErrnoError 44`), and takes the
 * lock beside both, so another process going in through the real path, or through the link as code
 * from before this took it, is refused. A real folder, written by PGlite, no Postgres.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { createPglite, resolveDataDir } from "./pglite";

async function main() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pglite-link-")));
  try {
    const real = join(root, "volume", "db");
    mkdirSync(real, { recursive: true });
    const link = join(root, "db");
    symlinkSync(real, link);
    assert.equal(resolveDataDir(link), real);
    assert.equal(resolveDataDir("memory://x"), "memory://x");
    assert.equal(resolveDataDir(join(root, "not-yet")), join(root, "not-yet"), "a folder that does not exist is used as given");

    const { db, pool } = createPglite(link);
    const r = await db.execute<{ ok: number }>(sql`select 1 as ok`);
    assert.equal(r.rows[0]?.ok, 1);
    assert.ok(existsSync(`${real}.lock`), "the lock beside the real folder");
    assert.ok(existsSync(`${link}.lock`), "and beside the link");

    // Another process, by either path, is refused while this one holds the folder.
    const probe = (dir: string) =>
      spawnSync(process.execPath, ["--import", "tsx", "-e", `require("./lib/db/pglite").takeFolderLock(${JSON.stringify(dir)})`], {
        cwd: process.cwd(),
        encoding: "utf8",
      });
    for (const dir of [real, link]) {
      const out = probe(dir);
      assert.notEqual(out.status, 0, `a second process on ${dir} is refused`);
      assert.match(out.stderr, /is in use by process/);
    }

    await pool.end();
    assert.ok(!existsSync(`${real}.lock`) && !existsSync(`${link}.lock`), "both locks go when it closes");
    console.log("pglite-link: ok");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
