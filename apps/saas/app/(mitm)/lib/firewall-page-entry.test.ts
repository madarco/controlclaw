import test from "node:test";
import assert from "node:assert/strict";
import { ORPCError } from "@orpc/server";
import { FIREWALL_LOGS_ENTRY, LOGINS_ENTRY, entryRedirect, entrySession, firewallPageEntry } from "./firewall-page-entry";

const session = { userId: "u1" };

test("signed in: straight on to the firewall's page, with the intent the console signed", async () => {
  const seen: unknown[] = [];
  const to = await firewallPageEntry({
    entry: FIREWALL_LOGS_ENTRY,
    fallback: "/dashboard/firewall/logs",
    session: async () => session,
    open: async (s) => {
      seen.push(s);
      return { url: "https://mitm-1.ccl.bot/__cc/doctor/logs/open#i=jwt" };
    },
  });
  assert.equal(to, "https://mitm-1.ccl.bot/__cc/doctor/logs/open#i=jwt");
  assert.deepEqual(seen, [session]);
});

test("not signed in: the login page, then back to the same entry", async () => {
  const open = async () => {
    throw new Error("must not be asked");
  };
  assert.equal(await firewallPageEntry({ entry: LOGINS_ENTRY, fallback: "/settings/secrets", session: async () => null, open }), "/login?returnUrl=%2Flogins%2Fopen");
  assert.equal(
    await firewallPageEntry({ entry: FIREWALL_LOGS_ENTRY, fallback: "/dashboard/firewall/logs", session: async () => null, open }),
    "/login?returnUrl=%2Fdashboard%2Ffirewall%2Flogs%2Fopen",
  );
});

test("a refusal (a member, the firewall down or too old): the console page that says why, and nothing logged", async () => {
  const logged: Error[] = [];
  const to = await firewallPageEntry({
    entry: LOGINS_ENTRY,
    fallback: "/settings/secrets",
    session: async () => session,
    open: async () => {
      throw new ORPCError("FORBIDDEN", { message: "Only an owner or admin can add website logins." });
    },
    log: (e) => logged.push(e),
  });
  assert.equal(to, "/settings/secrets");
  assert.deepEqual(logged, []);
});

test("a fault while opening: the same fallback, logged with a generic message and the cause", async () => {
  const logged: Error[] = [];
  const fault = new Error("connect ECONNREFUSED db.internal:5432");
  const to = await firewallPageEntry({
    entry: FIREWALL_LOGS_ENTRY,
    fallback: "/dashboard/firewall/logs",
    session: async () => session,
    open: async () => {
      throw fault;
    },
    log: (e) => logged.push(e),
  });
  assert.equal(to, "/dashboard/firewall/logs");
  assert.equal(logged.length, 1);
  assert.equal(logged[0].message, "Failed to open the firewall page for /dashboard/firewall/logs/open");
  assert.equal(logged[0].cause, fault);
});

test("a fault while reading the session: logged, and treated as not signed in", async () => {
  const logged: Error[] = [];
  const fault = new Error("session store down");
  const to = await firewallPageEntry({
    entry: LOGINS_ENTRY,
    fallback: "/settings/secrets",
    session: async () => {
      throw fault;
    },
    open: async () => ({ url: "never" }),
    log: (e) => logged.push(e),
  });
  assert.equal(to, "/login?returnUrl=%2Flogins%2Fopen");
  assert.equal(logged[0].message, "Failed to read the session for /logins/open");
  assert.equal(logged[0].cause, fault);
});

test("entrySession: signed out is null, any other failure is thrown on", async () => {
  class SignedOut extends Error {}
  const isSignedOut = (e: unknown) => e instanceof SignedOut;
  assert.deepEqual(await entrySession(async () => session, isSignedOut), session);
  assert.equal(await entrySession(async () => Promise.reject(new SignedOut()), isSignedOut), null);
  await assert.rejects(entrySession(async () => Promise.reject(new Error("db down")), isSignedOut), /db down/);
});

test("the redirect is not cached and sends no Referer", () => {
  const res = entryRedirect("https://mitm-1.ccl.bot/__cc/logins/open#i=jwt");
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "https://mitm-1.ccl.bot/__cc/logins/open#i=jwt");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
});
