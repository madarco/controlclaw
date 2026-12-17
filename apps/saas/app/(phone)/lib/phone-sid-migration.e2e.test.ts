import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pool } from "@/lib/db";
async function main() {
  const client = (await pool.connect()) as import("pg").PoolClient;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path = pg_temp");
    await client.query(
      "CREATE TEMP TABLE phone_account (account_sid text, account_key text UNIQUE, snapshot jsonb)",
    );
    await client.query(
      "CREATE UNIQUE INDEX phone_account_sid_unique ON phone_account (account_sid)",
    );
    await client.query(
      "CREATE TEMP TABLE phone_change (summary text, error text, sent_via text)",
    );
    await client.query(
      "CREATE TEMP TABLE firewall_command (action text, result jsonb)",
    );
    const sids = [`AC${"a".repeat(28)}1234`, `AC${"b".repeat(28)}1234`];
    const hash = (sid: string) =>
      createHash("sha256").update(sid.toLowerCase()).digest("hex");
    for (const [i, sid] of sids.entries()) {
      await client.query("INSERT INTO phone_account VALUES ($1, $2, $3)", [
        sid,
        i ? hash(sid) : null,
        { accountSid: sid },
      ]);
      await client.query("INSERT INTO phone_change VALUES ($1, $2, $3)", [
        `Connect Twilio account ${sid}`,
        sid,
        sid,
      ]);
      await client.query(
        "INSERT INTO firewall_command VALUES ('phone.confirm', $1)",
        [{ message: sid, data: { accountSid: sid } }],
      );
    }
    const migration = readFileSync(
      "lib/db/migrations/0092_phone-account-sid-mask.sql",
      "utf8",
    );
    await client.query(migration);
    const accounts = (
      await client.query("SELECT * FROM phone_account ORDER BY account_key")
    ).rows;
    assert.equal(accounts.length, 2);
    assert(accounts.every((a) => a.account_sid === "AC…1234"));
    assert.deepEqual(
      accounts.map((a) => a.account_key).sort(),
      sids.map(hash).sort(),
    );
    for (const table of ["phone_account", "phone_change", "firewall_command"]) {
      const rows = (await client.query(`SELECT * FROM ${table}`)).rows;
      for (const sid of sids) assert(!JSON.stringify(rows).includes(sid));
    }
    await assert.rejects(
      client.query("INSERT INTO phone_account VALUES ('AC…1234', $1, null)", [
        hash(sids[0]),
      ]),
    );
    console.log(
      "Phone migration masks existing metadata, permits suffix collisions and preserves hash reservations",
    );
  } finally {
    await client.query("ROLLBACK");
    client.release();
    await pool.end();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
