/**
 * DB-backed test for the sign-up check and sign-up requests (docs/features/sign-up.md), through
 * better-auth's real handler. BotID is forced to "bot" (its development override), and Cloudflare's
 * siteverify is answered by a fake `fetch`: token `good` passes, anything else fails.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(auth)/lib/human-check.e2e.test.ts" (needs the local Postgres)
 */
import assert from "node:assert/strict";
import { eq, inArray, like } from "drizzle-orm";

// Before lib/auth.ts and the check read them. NODE_ENV is not production here, so the override is honoured.
process.env.HUMAN_CHECK_DEV_VERDICT = "bot";
process.env.TURNSTILE_SITE_KEY = "test-site-key";
process.env.TURNSTILE_SECRET_KEY = "test-secret-key";
process.env.SIMULATE_EMAIL = "true";

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
    const body = new URLSearchParams(String(init?.body ?? ""));
    const ok = body.get("secret") === "test-secret-key" && body.get("response") === "good";
    return new Response(JSON.stringify({ success: ok }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return realFetch(input, init);
}) as typeof fetch;

let fails = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).stack ?? (e as Error).message}`);
  }
}

async function main() {
  const { auth } = await import("@/lib/auth");
  const { db, cuid } = await import("@/lib/db");
  const { member, organization, user } = await import("@/lib/db/schema/auth");
  const { signupRequest } = await import("@/lib/db/schema/signup-request");
  const { createSignupRequest, signupRequestStatus, hashSecret } = await import("./signup-request.server");

  const ctx = await auth.$context;
  const origin = new URL(ctx.baseURL).origin;
  const suffix = cuid().slice(0, 8).toLowerCase();
  const domain = `human-${suffix}.test.example.com`;

  async function call(path: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
    const response = await auth.handler(
      new Request(`${ctx.baseURL}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin, ...headers },
        body: JSON.stringify(body),
      }),
    );
    const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    return { status: response.status, json };
  }
  const signUp = (email: string, headers: Record<string, string> = {}) =>
    call("/sign-up/email", { email, password: "passw0rd-123", name: "Jamie Rivera" }, headers);
  const exists = async (email: string) => Boolean(await db.query.user.findFirst({ where: eq(user.email, email), columns: { id: true } }));

  /** A request as an agent would make it, and the secret that went to the inbox (read back from the row's hash). */
  async function agentRequest(email: string) {
    const created = await createSignupRequest({ email, name: "Jamie Rivera", requestedBy: "Test agent", source: "agent", headers: new Headers() });
    assert.ok(created.ok, JSON.stringify(created));
    // The secret is never returned; the test sets a known one on the row instead.
    const secret = `secret-${cuid()}`;
    await db.update(signupRequest).set({ secretHash: hashSecret(secret) }).where(eq(signupRequest.id, created.id));
    return { id: created.id, secret, link: created.link };
  }

  try {
    await check("a flagged sign-up is refused with the confirm step, and nothing is created", async () => {
      const email = `flagged@${domain}`;
      const result = await signUp(email);
      assert.equal(result.status, 403);
      assert.equal(result.json?.code, "HUMAN_CHECK_REQUIRED");
      assert.equal(result.json?.turnstileSiteKey, "test-site-key");
      assert.equal(await exists(email), false);
    });

    await check("a Turnstile token Cloudflare refuses is refused too", async () => {
      const email = `badtoken@${domain}`;
      const result = await signUp(email, { "x-turnstile-token": "bad" });
      assert.equal(result.status, 403);
      assert.equal(await exists(email), false);
    });

    await check("with a good Turnstile token the account is created", async () => {
      const email = `goodtoken@${domain}`;
      const result = await signUp(email, { "x-turnstile-token": "good" });
      assert.equal(result.status, 200, JSON.stringify(result.json));
      assert.equal(await exists(email), true);
    });

    await check("our own server-side calls are not checked", async () => {
      const email = `server@${domain}`;
      await auth.api.signUpEmail({ body: { email, password: "passw0rd-123", name: "Server" } });
      assert.equal(await exists(email), true);
    });

    await check("a magic link to an existing account is not checked; one that would create an account is", async () => {
      const existing = await call("/sign-in/magic-link", { email: `goodtoken@${domain}` });
      assert.equal(existing.status, 200, JSON.stringify(existing.json));
      const fresh = await call("/sign-in/magic-link", { email: `newlink@${domain}` });
      assert.equal(fresh.status, 403);
      assert.equal(fresh.json?.code, "HUMAN_CHECK_REQUIRED");
      const passed = await call("/sign-in/magic-link", { email: `newlink@${domain}` }, { "x-turnstile-token": "good" });
      assert.equal(passed.status, 200);
    });

    await check("with keys, the agent's request still needs Turnstile from a flagged browser", async () => {
      const email = `agent-keys@${domain}`;
      const req = await agentRequest(email);
      assert.equal((await signUp(email, { "x-signup-request": `${req.id}.${req.secret}` })).status, 403);
      // Refused calls do not use the link up.
      assert.equal((await signupRequestStatus(req.id))?.state, "pending");
      const ok = await signUp(email, { "x-signup-request": req.id, "x-turnstile-token": "good" });
      assert.equal(ok.status, 200, JSON.stringify(ok.json));
      assert.equal((await signupRequestStatus(req.id))?.state, "completed");
      const row = await db.query.signupRequest.findFirst({ where: eq(signupRequest.id, req.id) });
      const created = await db.query.user.findFirst({ where: eq(user.email, email), columns: { id: true } });
      assert.equal(row?.userId, created?.id, "the request was not linked to the new user");
    });

    await check("without keys, only the emailed link gets a flagged browser through, once", async () => {
      process.env.TURNSTILE_SITE_KEY = "off";
      try {
        const email = `agent-nokeys@${domain}`;
        const req = await agentRequest(email);
        const agentOnly = await signUp(email, { "x-signup-request": req.id });
        assert.equal(agentOnly.status, 403);
        assert.equal(agentOnly.json?.turnstileSiteKey, null);
        const wrongSecret = await signUp(email, { "x-signup-request": `${req.id}.not-the-secret-0000` });
        assert.equal(wrongSecret.status, 403);
        const plain = await signUp(`plain-nokeys@${domain}`);
        assert.equal(plain.status, 403, "a flagged sign-up with no link got through");
        const ok = await signUp(email, { "x-signup-request": `${req.id}.${req.secret}` });
        assert.equal(ok.status, 200, JSON.stringify(ok.json));
        const again = await signUp(`second@${domain}`, { "x-signup-request": `${req.id}.${req.secret}` });
        assert.equal(again.status, 400);
        assert.equal(again.json?.code, "SIGNUP_REQUEST_INVALID");
      } finally {
        process.env.TURNSTILE_SITE_KEY = "test-site-key";
      }
    });

    await check("without keys, a magic link to a new address goes through: the link itself is the inbox proof", async () => {
      process.env.TURNSTILE_SITE_KEY = "off";
      try {
        const sent = await call("/sign-in/magic-link", { email: `nokeys-link@${domain}` });
        assert.equal(sent.status, 200, JSON.stringify(sent.json));
      } finally {
        process.env.TURNSTILE_SITE_KEY = "test-site-key";
      }
    });

    await check("a sign-up the endpoint refuses gives the link back", async () => {
      const email = `refused@${domain}`;
      const req = await agentRequest(email);
      // Past the check (good token), then refused by better-auth itself: the password is too short.
      const short = await call(
        "/sign-up/email",
        { email, password: "short", name: "Jamie Rivera" },
        { "x-signup-request": req.id, "x-turnstile-token": "good" },
      );
      assert.equal(short.status, 400, JSON.stringify(short.json));
      assert.equal((await signupRequestStatus(req.id))?.state, "pending", "the refused sign-up used the link up");
      const ok = await signUp(email, { "x-signup-request": req.id, "x-turnstile-token": "good" });
      assert.equal(ok.status, 200, JSON.stringify(ok.json));
    });

    await check("a request for an address that has an account is refused before it is used, and links nobody", async () => {
      const email = `goodtoken@${domain}`;
      const req = await agentRequest(email);
      const result = await signUp(email, { "x-signup-request": req.id, "x-turnstile-token": "good" });
      assert.equal(result.status, 400);
      assert.equal(result.json?.code, "SIGNUP_REQUEST_ACCOUNT_EXISTS");
      const row = await db.query.signupRequest.findFirst({ where: eq(signupRequest.id, req.id) });
      assert.equal(row?.usedAt, null);
      assert.equal(row?.userId, null);
    });

    await check("an older account with the address never marks a request done", async () => {
      const { completeSignupRequest } = await import("./signup-request.server");
      const req = await agentRequest(`older@${domain}`);
      const row = (await db.query.signupRequest.findFirst({ where: eq(signupRequest.id, req.id) }))!;
      assert.equal(await completeSignupRequest(row, { id: "nobody", createdAt: new Date(row.createdAt.getTime() - 60_000) }), false);
      assert.equal((await signupRequestStatus(req.id))?.state, "pending");
    });

    await check("a request is for one address, and expires", async () => {
      const email = `bound@${domain}`;
      const req = await agentRequest(email);
      const other = await signUp(`other@${domain}`, { "x-signup-request": `${req.id}.${req.secret}`, "x-turnstile-token": "good" });
      assert.equal(other.status, 400);
      await db.update(signupRequest).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(signupRequest.id, req.id));
      assert.equal((await signupRequestStatus(req.id))?.state, "expired");
      const late = await signUp(email, { "x-signup-request": `${req.id}.${req.secret}`, "x-turnstile-token": "good" });
      assert.equal(late.status, 400);
      assert.equal(await exists(email), false);
    });

    await check("the same answer for an address that has an account; three a day per address", async () => {
      const email = `goodtoken@${domain}`;
      const first = await createSignupRequest({ email, name: "J", source: "agent", headers: new Headers() });
      assert.ok(first.ok);
      assert.deepEqual(Object.keys(first).sort(), ["expiresAt", "id", "link", "next", "ok"]);
      await createSignupRequest({ email, name: "J", source: "agent", headers: new Headers() });
      await createSignupRequest({ email, name: "J", source: "agent", headers: new Headers() });
      const fourth = await createSignupRequest({ email, name: "J", source: "agent", headers: new Headers() });
      assert.equal(fourth.ok, false);
    });

    await check("five a network an hour", async () => {
      const headers = new Headers({ "x-real-ip": `198.51.100.${Math.floor(Math.random() * 200) + 1}` });
      for (let i = 0; i < 5; i++) {
        const ok = await createSignupRequest({ email: `net${i}@${domain}`, name: "J", source: "agent", headers });
        assert.ok(ok.ok, `request ${i + 1} refused`);
      }
      const sixth = await createSignupRequest({ email: `net5@${domain}`, name: "J", source: "agent", headers });
      assert.equal(sixth.ok, false);
    });
  } finally {
    await db.delete(signupRequest).where(like(signupRequest.email, `%@${domain}`));
    const users = await db.select({ id: user.id }).from(user).where(like(user.email, `%@${domain}`));
    const ids = users.map((u) => u.id);
    if (ids.length) {
      const orgs = await db.select({ id: member.organizationId }).from(member).where(inArray(member.userId, ids));
      await db.delete(user).where(inArray(user.id, ids));
      if (orgs.length) await db.delete(organization).where(inArray(organization.id, orgs.map((o) => o.id)));
    }
    globalThis.fetch = realFetch;
  }

  console.log(fails ? `\n${fails} failed` : "\nall passed");
  process.exit(fails ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
