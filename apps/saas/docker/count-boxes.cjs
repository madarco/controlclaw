// `cc-console-entrypoint boxes` (apps/saas/docker/entrypoint.sh): what the stopped console still
// manages, read from its own database, as one JSON line. `controlclaw console down --purge` asks this
// before it deletes the data: agents and firewalls on any server (this machine, a server over SSH,
// Hetzner) whose only record is this database.
//
// Run only while the entrypoint holds the volume's lock, so the console is not running.
"use strict";
const { PGlite } = require("@electric-sql/pglite");

async function main() {
  const db = new PGlite(process.env.PGLITE_DIR);
  try {
    const exists = await db.query("select to_regclass('public.vm') is not null as vm, to_regclass('public.docker_host') is not null as dh");
    const { vm, dh } = exists.rows[0];
    if (!vm) return { boxes: [] };
    const join = dh ? "left join docker_host h on h.id = v.docker_host_id" : "";
    const where = dh ? "coalesce(h.name, '')" : "''";
    const r = await db.query(
      `select v.name, v.role::text as role, v.provider::text as provider, v.status::text as status, ${where} as host, ${dh ? "coalesce(h.kind, '')" : "''"} as host_kind from vm v ${join} order by v.created_at`,
    );
    return { boxes: r.rows };
  } finally {
    await db.close();
  }
}

main().then(
  (out) => process.stdout.write(`${JSON.stringify(out)}\n`),
  (error) => {
    console.error(`could not read the console's database: ${error && error.message ? error.message : error}`);
    process.exit(1);
  },
);
