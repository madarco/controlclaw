/**
 * ControlClaw's own credit at the AI Gateway: the 15-minute check, the ops alert and its dedupe,
 * what a firewall's 402 report does, and what the console is told. The gateway and Resend are
 * faked; nothing leaves this machine.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(llm)/lib/gateway-credit.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { gatewayCredit } from "@/lib/db/schema/llm";
import { event } from "@/lib/db/schema/events";
import { setGatewayFetch } from "./ai-gateway-keys.server";
import {
  DEFAULT_LOW_USD,
  getGatewayCredit,
  isPaused,
  lowThresholdUsd,
  onGatewayNoCreditReport,
  onGatewayRecoveredReport,
  opsRecipients,
  PAUSE_TTL_MS,
  READ_FAILURE_ALERT_MS,
  runCheckGatewayCredit,
  STALE_READ_MS,
  stateFor,
} from "./gateway-credit.server";

process.env.AI_GATEWAY_ADMIN_TOKEN = "test-token";
process.env.AI_GATEWAY_TEAM_ID = "team_test";
process.env.GATEWAY_CREDIT_LOW_USD = "20";
process.env.OPS_ALERT_EMAILS = "ops@test.example.com, second@test.example.com";
// `lib/email` reads SIMULATE_EMAIL when it loads, which is before any line here runs, so this is
// the one setting that has to be right in `.env` already. It is, in dev and in CI, and the test
// says so rather than quietly sending real mail if it ever is not.
if (process.env.SIMULATE_EMAIL !== "true") throw new Error("This test needs SIMULATE_EMAIL=true in apps/saas/.env");

let fails = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
}

// ---- fake gateway ----
let balance = "95.50";
let totalUsed = "4.50";
let creditStatus = 200;
const calls: string[] = [];
setGatewayFetch((async (url: string | URL) => {
  const u = new URL(String(url));
  // Not the hostname: `AI_GATEWAY_URL` may point this at the local fake, which is the whole point
  // of that variable. What must hold either way is the path and the team it is scoped to.
  calls.push(`${u.pathname}?teamId=${u.searchParams.get("teamId") ?? ""}`);
  if (u.pathname === "/v1/credits") {
    if (creditStatus !== 200) return new Response(JSON.stringify({ error: { message: "nope" } }), { status: creditStatus, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ balance, total_used: totalUsed }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response("{}", { status: 404 });
}) as unknown as typeof fetch);

const emailed: string[] = [];
const realLog = console.log;
console.log = (...args: unknown[]) => {
  const line = String(args[0] ?? "");
  if (line.startsWith("[email] simulated send to ")) emailed.push(line);
  else realLog(...args);
};

const reset = async () => {
  await db.delete(gatewayCredit);
  await db.delete(event).where(eq(event.type, "gateway_credit.alert"));
  emailed.length = 0;
  calls.length = 0;
};
const row = () => db.query.gatewayCredit.findFirst({ where: eq(gatewayCredit.id, "default") });
const minutes = (n: number) => new Date(Date.UTC(2026, 8, 24, 12, 0, 0) + n * 60_000);

async function main() {
  realLog("AI Gateway credit");

  await check("the threshold and the recipients come from the environment", async () => {
    assert.equal(lowThresholdUsd(), 20);
    assert.deepEqual(opsRecipients(), ["ops@test.example.com", "second@test.example.com"]);
  });

  await check("a threshold that is set but blank falls back to the default", async () => {
    const real = process.env.GATEWAY_CREDIT_LOW_USD;
    for (const bad of ["", "  ", "lots", "-5", "0"]) {
      process.env.GATEWAY_CREDIT_LOW_USD = bad;
      assert.equal(lowThresholdUsd(), DEFAULT_LOW_USD, `"${bad}" must not turn the early warning off`);
    }
    delete process.env.GATEWAY_CREDIT_LOW_USD;
    assert.equal(lowThresholdUsd(), DEFAULT_LOW_USD);
    process.env.GATEWAY_CREDIT_LOW_USD = real;
  });

  await check("the level is read off the balance", async () => {
    assert.equal(stateFor(95.5, 20), "ok");
    assert.equal(stateFor(19.99, 20), "low");
    assert.equal(stateFor(0, 20), "empty");
    assert.equal(stateFor(-3, 20), "empty");
  });

  await check("a healthy balance is recorded and nobody is emailed", async () => {
    await reset();
    balance = "95.50";
    totalUsed = "4.50";
    const r = await runCheckGatewayCredit(minutes(0));
    assert.equal(r.state, "ok");
    assert.equal(r.balanceUsd, 95.5);
    const stored = await row();
    assert.equal(stored?.state, "ok");
    assert.equal(stored?.balanceUsd, 95.5);
    assert.equal(stored?.totalUsedUsd, 4.5);
    assert.deepEqual(emailed, []);
    assert.equal(calls[0], "/v1/credits?teamId=team_test", "the balance is read from the gateway's own endpoint, scoped to our team");
  });

  await check("under the threshold emails ops once, then not again for a day", async () => {
    await reset();
    balance = "12.00";
    await runCheckGatewayCredit(minutes(0));
    assert.equal(emailed.length, 2, "one per recipient");
    assert.match(emailed[0], /AI Gateway credit is low/);
    emailed.length = 0;

    await runCheckGatewayCredit(minutes(15));
    await runCheckGatewayCredit(minutes(60));
    assert.deepEqual(emailed, [], "a level that is not getting worse waits out the day");

    await runCheckGatewayCredit(minutes(24 * 60 + 1));
    assert.equal(emailed.length, 2, "and then says so again");
  });

  await check("falling to zero emails at once, even inside the day", async () => {
    await reset();
    balance = "12.00";
    await runCheckGatewayCredit(minutes(0));
    emailed.length = 0;
    balance = "0";
    await runCheckGatewayCredit(minutes(5));
    assert.equal(emailed.length, 2);
    assert.match(emailed[0], /credit is gone/);
    assert.equal((await row())?.state, "empty");
  });

  await check("an alert is an event as well as an email", async () => {
    await reset();
    balance = "0";
    await runCheckGatewayCredit(minutes(0));
    const rows = await db.query.event.findMany({ where: eq(event.type, "gateway_credit.alert") });
    assert.equal(rows.length, 1);
    assert.equal((rows[0].payload as { level?: string }).level, "empty");
    assert.equal((rows[0].payload as { balanceUsd?: number }).balanceUsd, 0);
    assert.equal(rows[0].organizationId, null, "our bill is nobody's organisation");
  });

  await check("an empty balance pauses the included tokens for everyone", async () => {
    await reset();
    balance = "0";
    await runCheckGatewayCredit(minutes(0));
    const view = await getGatewayCredit(minutes(1));
    assert.equal(view.paused, true);
    assert.equal(view.state, "empty");
  });

  await check("a topped-up balance un-pauses and forgets the refusals", async () => {
    await reset();
    balance = "0";
    await runCheckGatewayCredit(minutes(0));
    await onGatewayNoCreditReport({ id: "vm-mitm" }, { command_id: "included.no-credit:1", ok: false, status: "gateway_no_credit", message: "", data: { seen: 4 } }, minutes(1));
    assert.equal((await getGatewayCredit(minutes(2))).paused, true, "empty pauses on its own");

    balance = "50.00";
    await runCheckGatewayCredit(minutes(20));
    const stored = await row();
    assert.equal(stored?.state, "ok");
    assert.equal(stored?.refusalCount, 0);
    assert.equal(stored?.refusalAt, null);
    assert.equal(stored?.alertedState, null, "the next outage is emailed straight away");
    assert.equal((await getGatewayCredit(minutes(21))).paused, false);
  });

  await check("a firewall's report counts the refusals and checks the balance itself", async () => {
    await reset();
    balance = "0";
    // The row starts clean, so the report has nothing to go on but the gateway.
    await onGatewayNoCreditReport({ id: "vm-mitm" }, { command_id: "included.no-credit:1", ok: false, status: "gateway_no_credit", message: "", data: { seen: 3 } }, minutes(0));
    const stored = await row();
    assert.equal(stored?.refusalCount, 3);
    assert.equal(stored?.refusalBoxId, "vm-mitm");
    assert.equal(stored?.state, "empty", "the balance settled it, not the report");
    assert.equal(emailed.length, 2, "ops hears about it without waiting for the next cron run");
  });

  // ---- one organization must not be able to pause every other one ----

  await check("a report never writes state, whatever the balance turns out to be", async () => {
    await reset();
    balance = "95.50";
    await runCheckGatewayCredit(minutes(0));
    assert.equal((await row())?.state, "ok");
    // Inside REPORT_CHECK_MS, so this report cannot even trigger a read: all it may do is count.
    await onGatewayNoCreditReport({ id: "vm-hostile" }, { command_id: "included.no-credit:1", ok: false, status: "gateway_no_credit", message: "", data: { seen: 99 } }, minutes(0.2));
    const stored = await row();
    assert.equal(stored?.state, "ok", "a box may not move the state every other customer reads");
    assert.equal(stored?.refusalCount, 99, "it may say what it saw");
    assert.equal(isPaused(stored, minutes(0.3)), false, "and nobody is paused on its word alone");
  });

  await check("a box reporting every 30 seconds cannot hold the banner up", async () => {
    await reset();
    balance = "95.50";
    await runCheckGatewayCredit(minutes(0));
    // The report interval that beat the old 60-second damper: every report lands inside it, so
    // none of them triggers a read, and the reading from minute 0 has to be what decides.
    for (let i = 1; i <= 20; i++) {
      await onGatewayNoCreditReport({ id: "vm-hostile" }, { command_id: `included.no-credit:${i}`, ok: false, status: "gateway_no_credit", message: "", data: { seen: 5 } }, minutes(i * 0.5));
      assert.equal(isPaused(await row(), minutes(i * 0.5)), false, `paused at minute ${i * 0.5}`);
    }
    assert.deepEqual(emailed, [], "and nobody was emailed either");
  });

  await check("low plus a report is not paused while the reading is fresh", async () => {
    await reset();
    balance = "12.00";
    await runCheckGatewayCredit(minutes(0));
    emailed.length = 0;
    await onGatewayNoCreditReport({ id: "vm-mitm" }, { command_id: "included.no-credit:1", ok: false, status: "gateway_no_credit", message: "", data: { seen: 4 } }, minutes(0.2));
    const stored = await row();
    assert.equal(stored?.state, "low");
    assert.equal(isPaused(stored, minutes(0.5)), false, "$12 in the account is $12 in the account");
  });

  await check("a report does pause once our own reading has gone stale", async () => {
    await reset();
    balance = "95.50";
    await runCheckGatewayCredit(minutes(0));
    // No read since; the report is all we have.
    await db.update(gatewayCredit).set({ refusalAt: minutes(30), refusalCount: 2 }).where(eq(gatewayCredit.id, "default"));
    const stored = await row();
    assert.equal(isPaused(stored, new Date(minutes(0).getTime() + STALE_READ_MS - 60_000)), false, "still fresh: the reading wins");
    assert.equal(isPaused(stored, new Date(minutes(30).getTime() + 60_000)), true, "stale: the agents win");
  });

  await check("a report pauses when the last read failed, however recent", async () => {
    await reset();
    balance = "95.50";
    await runCheckGatewayCredit(minutes(0));
    creditStatus = 500;
    await runCheckGatewayCredit(minutes(1));
    creditStatus = 200;
    await db.update(gatewayCredit).set({ refusalAt: minutes(1), refusalCount: 1 }).where(eq(gatewayCredit.id, "default"));
    assert.equal(isPaused(await row(), minutes(2)), true, "a reading we could not take cannot contradict the agents");
  });

  // ---- clearing on a call that got through ----

  await check("a recovery report clears the refusals", async () => {
    await reset();
    balance = "95.50";
    await runCheckGatewayCredit(minutes(0));
    await db.update(gatewayCredit).set({ refusalAt: minutes(30), refusalCount: 6, refusalBoxId: "vm-mitm" }).where(eq(gatewayCredit.id, "default"));
    assert.equal(isPaused(await row(), minutes(31)), true);
    await onGatewayRecoveredReport({ id: "vm-mitm" }, minutes(31));
    const stored = await row();
    assert.equal(stored?.refusalAt, null);
    assert.equal(stored?.refusalCount, 0);
    assert.equal(isPaused(stored, minutes(31)), false);
  });

  await check("a recovery report cannot un-pause a balance we read as empty", async () => {
    await reset();
    balance = "0";
    await runCheckGatewayCredit(minutes(0));
    await onGatewayRecoveredReport({ id: "vm-hostile" }, minutes(1));
    assert.equal((await row())?.state, "empty");
    assert.equal(isPaused(await row(), minutes(2)), true, "only a reading says the money is back");
  });

  // ---- a balance that stays unreadable ----

  await check("reads that keep failing alert ops, but only after hours of it", async () => {
    await reset();
    balance = "95.50";
    await runCheckGatewayCredit(minutes(0));
    creditStatus = 500;
    await runCheckGatewayCredit(minutes(15));
    await runCheckGatewayCredit(minutes(30));
    assert.deepEqual(emailed, [], "a bad hour is not an alert");
    assert.equal((await row())?.readFailures, 2);

    const past = READ_FAILURE_ALERT_MS / 60_000 + 15;
    await runCheckGatewayCredit(minutes(past));
    creditStatus = 200;
    assert.equal(emailed.length, 2, "once it has been hours, ops hears");
    assert.match(emailed[0], /balance cannot be read/);
    assert.equal((await row())?.readFailures, 3);
  });

  await check("a read that comes back clears the failure run", async () => {
    await reset();
    balance = "95.50";
    creditStatus = 500;
    await runCheckGatewayCredit(minutes(0));
    assert.equal((await row())?.readFailures, 1);
    creditStatus = 200;
    await runCheckGatewayCredit(minutes(15));
    const stored = await row();
    assert.equal(stored?.readFailures, 0);
    assert.equal(stored?.failingSince, null);
    assert.equal(stored?.lastError, null);
  });

  // ---- one alert, once ----

  await check("two checks racing send one email, not two", async () => {
    await reset();
    balance = "0";
    await Promise.all([runCheckGatewayCredit(minutes(0)), runCheckGatewayCredit(minutes(0))]);
    assert.equal(emailed.length, 2, "two recipients, one alert");
  });

  await check("a retry of a run that already alerted does not alert again", async () => {
    await reset();
    balance = "0";
    await runCheckGatewayCredit(minutes(0));
    assert.equal(emailed.length, 2);
    emailed.length = 0;
    // What an Inngest retry looks like: the same run, again, with the row as it left it.
    await runCheckGatewayCredit(minutes(0));
    assert.deepEqual(emailed, [], "the window was claimed before the email went out");
  });

  await check("a report the balance contradicts pauses nothing and emails nobody", async () => {
    await reset();
    balance = "95.50";
    await onGatewayNoCreditReport({ id: "vm-mitm" }, { command_id: "included.no-credit:1", ok: false, status: "gateway_no_credit", message: "", data: { seen: 1 } }, minutes(0));
    const stored = await row();
    assert.equal(stored?.state, "ok");
    assert.deepEqual(emailed, []);
    assert.equal((await getGatewayCredit(minutes(1))).paused, false);
  });

  await check("reports that land together do not lose each other's count", async () => {
    await reset();
    balance = "0";
    await Promise.all(
      ["vm-a", "vm-b", "vm-c", "vm-d", "vm-e"].map((id) =>
        onGatewayNoCreditReport({ id }, { command_id: "included.no-credit:1", ok: false, status: "gateway_no_credit", message: "", data: { seen: 2 } }, minutes(0)),
      ),
    );
    assert.equal((await row())?.refusalCount, 10, "every report is added, not read-and-written-back");
  });

  await check("many firewalls reporting the same outage cost one call to the gateway", async () => {
    await reset();
    balance = "0";
    await onGatewayNoCreditReport({ id: "vm-a" }, { command_id: "included.no-credit:1", ok: false, status: "gateway_no_credit", message: "", data: { seen: 2 } }, minutes(0));
    const after = calls.length;
    for (const id of ["vm-b", "vm-c", "vm-d"]) {
      await onGatewayNoCreditReport({ id }, { command_id: "included.no-credit:2", ok: false, status: "gateway_no_credit", message: "", data: { seen: 1 } }, minutes(0.5));
    }
    assert.equal(calls.length, after, "inside the window, the balance we just read stands");
    assert.equal((await row())?.refusalCount, 5, "every report still counts");
  });

  await check("a gateway we cannot reach does not un-pause a balance we know is empty", async () => {
    await reset();
    balance = "0";
    await runCheckGatewayCredit(minutes(0));
    assert.equal((await getGatewayCredit(minutes(1))).paused, true);
    creditStatus = 500;
    const r = await runCheckGatewayCredit(minutes(15));
    creditStatus = 200;
    assert.equal(r.state, "empty", "only a reading says the money is back");
    assert.equal((await row())?.state, "empty");
    assert.equal((await getGatewayCredit(minutes(90))).paused, true, "and it stays paused past the refusal window");
  });

  await check("a gateway we cannot reach is unknown, not empty", async () => {
    await reset();
    balance = "95.50";
    await runCheckGatewayCredit(minutes(0));
    creditStatus = 500;
    const r = await runCheckGatewayCredit(minutes(15));
    creditStatus = 200;
    assert.equal(r.state, "unknown");
    const stored = await row();
    assert.equal(stored?.state, "unknown");
    assert.equal(stored?.balanceUsd, 95.5, "the last good reading is kept");
    assert.match(stored?.lastError ?? "", /HTTP 500/);
    assert.deepEqual(emailed, [], "a network blip is not an outage");
    assert.equal((await getGatewayCredit(minutes(16))).paused, false, "and nothing is paused on it alone");
  });

  await check("no reading at all plus agents being refused does pause", async () => {
    await reset();
    await db.insert(gatewayCredit).values({ id: "default", state: "unknown", refusalAt: minutes(0), refusalCount: 2 });
    assert.equal(isPaused(await row(), minutes(1)), true, "nothing of our own to weigh it against");
  });

  await check("a refusal nobody has repeated stops pausing on its own", async () => {
    await reset();
    await db.insert(gatewayCredit).values({ id: "default", state: "unknown", refusalAt: minutes(0), refusalCount: 2 });
    assert.equal(isPaused(await row(), new Date(minutes(0).getTime() + PAUSE_TTL_MS + 1)), false);
  });

  await check("nothing recorded is nothing paused", async () => {
    await reset();
    assert.equal(isPaused(undefined), false);
    const view = await getGatewayCredit();
    assert.equal(view.state, "unknown");
    assert.equal(view.paused, false);
  });

  await check("a deployment with no gateway configured does nothing at all", async () => {
    await reset();
    const token = process.env.AI_GATEWAY_ADMIN_TOKEN;
    delete process.env.AI_GATEWAY_ADMIN_TOKEN;
    const r = await runCheckGatewayCredit(minutes(0));
    process.env.AI_GATEWAY_ADMIN_TOKEN = token;
    assert.equal(r.skipped, "not_configured");
    assert.equal(await row(), undefined);
  });

  await reset();
  console.log = realLog;
  realLog(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  process.exit(fails ? 1 : 0);
}

void main();
