/**
 * An account whose address was never confirmed, and the first proof of the address
 * (docs/features/sign-in.md, "An address somebody else signed up with"), plus password reset,
 * change and set (docs/features/sign-in.md, "Passwords").
 *
 * The threat: a stranger signs up with a password for someone else's address, then adds a passkey,
 * two-factor, an API key, a connected MCP app, a second tab and a pending invitation. On main, the
 * owner's email link removed only the password and the sessions, and two-factor locked the owner
 * out; the confirmation link removed nothing.
 *
 * Every session check uses the cookie as a browser sends it, cached copy included.
 *
 * Run: set -a; source .env; set +a; npx tsx -r ./scripts/server-only-shim.cjs lib/auth.unconfirmed-account.e2e.test.ts
 */
import assert from "node:assert/strict";
import { and, eq, like } from "drizzle-orm";

process.env.SIMULATE_EMAIL = "true";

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
  const { account, apikey, invitation, member, organization, passkey, session, teamMember, twoFactor, user, verification } = await import("@/lib/db/schema/auth");
  const { oauthAccessToken, oauthClient, oauthConsent, oauthRefreshToken } = await import("@/lib/db/schema/oauth");
  const { event } = await import("@/lib/db/schema/events");
  const { createEmailVerificationToken } = await import("better-auth/api");
  const { call, ORPCError } = await import("@orpc/server");
  const { proveAddress } = await import("@/app/(auth)/lib/unconfirmed-account.actions");
  const { readProofLink, reportUnconfirmedAccount, CONFIRM_ADDRESS_PAGE } = await import("./auth.unconfirmed-account");
  const { resolvePublicCaller } = await import("./mcp/caller");
  const { ORG_CLAIM } = await import("./mcp/config");
  const { passwordRouter } = await import("@/app/(iam)/lib/password.rpc");
  const { llmCredential } = await import("@/lib/db/schema/llm");
  const { claimTestHooks } = await import("./auth.unconfirmed-account");
  const { endedWaysIn, inFlightTestHooks } = await import("./auth.in-flight");
  const { totp } = await import("./totp-authenticator");

  const ctx = await auth.$context;
  const origin = new URL(ctx.baseURL).origin;
  const suffix = cuid().slice(0, 8).toLowerCase();
  const domain = `unconfirmed-${suffix}.test.example.com`;
  const PASSWORD = "passw0rd-123";
  const madeUsers: string[] = [];

  const request = (method: "GET" | "POST", path: string, body?: unknown, cookie?: string) =>
    auth.handler(
      new Request(`${ctx.baseURL}${path}`, {
        method,
        headers: { origin, ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
  const cookiesOf = (response: Response) =>
    response.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .filter((c) => !/=$/.test(c))
      .join("; ");
  const hasSession = (response: Response) => /session_token=[^;]+/.test(response.headers.getSetCookie().join(";"));
  const sessionFor = (cookie: string) => auth.api.getSession({ headers: new Headers({ cookie }) });
  const userRow = async (id: string) => (await db.query.user.findFirst({ where: eq(user.id, id) }))!;
  /** The path after the API's base URL, as a browser would follow the email's link. */
  const apiPath = (location: string) => new URL(location).pathname.replace(/^\/api\/auth/, "") + new URL(location).search;

  async function passwordAccount(email: string): Promise<{ id: string; cookie: string }> {
    const up = await request("POST", "/sign-up/email", { email, password: PASSWORD, name: "Jamie Rivera" });
    assert.equal(up.status, 200, `sign-up answered ${up.status}`);
    const row = (await db.query.user.findFirst({ where: eq(user.email, email) }))!;
    madeUsers.push(row.id);
    assert.equal(row.emailVerified, false, "a password sign-up starts unconfirmed");
    const signIn = await request("POST", "/sign-in/email", { email, password: PASSWORD });
    assert.equal(signIn.status, 200);
    return { id: row.id, cookie: cookiesOf(signIn) };
  }

  async function emailLinkUrl(email: string, callbackURL = "/dashboard"): Promise<string> {
    const sent = await request("POST", "/sign-in/magic-link", { email, callbackURL });
    assert.equal(sent.status, 200);
    const rows = await db.select().from(verification).where(like(verification.value, `%"${email}"%`));
    const token = rows
      .map((r) => r.identifier)
      .filter((i) => i.startsWith("magic-link:"))
      .pop()!
      .replace(/^magic-link:/, "");
    return `/magic-link/verify?token=${encodeURIComponent(token)}&callbackURL=${encodeURIComponent(callbackURL)}`;
  }

  const orgOf = async (userId: string) => (await db.query.member.findFirst({ where: eq(member.userId, userId), columns: { organizationId: true } }))!.organizationId;

  /** Every way in a stranger can add after signing up, plus a pending invitation and a second tab. */
  async function setUpEveryWayIn(userId: string, email: string) {
    const organizationId = await orgOf(userId);
    // Before two-factor is on, or this sign-in would get a challenge instead of a session.
    const secondTab = cookiesOf(await request("POST", "/sign-in/email", { email, password: PASSWORD }));
    await db.insert(passkey).values({ id: cuid(), name: "a key", publicKey: "pk", userId, credentialID: `cred-${cuid()}`, counter: 0, deviceType: "singleDevice", backedUp: false });
    await db.insert(twoFactor).values({ id: cuid(), secret: "a-secret", backupCodes: "some-codes", userId });
    await db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, userId));
    await db.insert(account).values({ id: cuid(), accountId: `gh-${cuid()}`, providerId: "github", userId });
    const apiKey = ((await auth.api.createApiKey({ body: { userId, name: "a key" } })) as { key: string }).key;
    const clientId = `client-${cuid()}`;
    await db.insert(oauthClient).values({ id: cuid(), clientId, userId, redirectUris: ["https://example.test/cb"] } as typeof oauthClient.$inferInsert);
    const now = new Date();
    const later = new Date(Date.now() + 86_400_000);
    await db.insert(oauthRefreshToken).values({ id: cuid(), token: `rt-${cuid()}`, clientId, userId, expiresAt: later, createdAt: now, scopes: ["openid"] } as typeof oauthRefreshToken.$inferInsert);
    await db.insert(oauthAccessToken).values({ id: cuid(), token: `at-${cuid()}`, clientId, userId, expiresAt: later, createdAt: now, scopes: ["openid"] } as typeof oauthAccessToken.$inferInsert);
    await db.insert(oauthConsent).values({ id: cuid(), clientId, userId, referenceId: organizationId, scopes: ["openid", "cc:read"], createdAt: now, updatedAt: now } as typeof oauthConsent.$inferInsert);
    const invitationId = cuid();
    await db.insert(invitation).values({ id: invitationId, organizationId, email: `accomplice@${domain}`, role: "admin", status: "pending", expiresAt: later, inviterId: userId });
    return { apiKey, clientId, organizationId, invitationId, secondTab };
  }

  const mcpClaims = (userId: string, organizationId: string, clientId: string) => ({ sub: userId, [ORG_CLAIM]: organizationId, azp: clientId, scope: "cc:read" });

  async function waysIn(userId: string, apiKey: string) {
    const count = async (rows: Promise<unknown[]>) => (await rows).length;
    return {
      password: await count(db.select().from(account).where(and(eq(account.userId, userId), eq(account.providerId, "credential")))),
      linked: await count(db.select().from(account).where(and(eq(account.userId, userId), eq(account.providerId, "github")))),
      passkeys: await count(db.select().from(passkey).where(eq(passkey.userId, userId))),
      twoFactor: await count(db.select().from(twoFactor).where(eq(twoFactor.userId, userId))),
      twoFactorEnabled: (await userRow(userId)).twoFactorEnabled ?? false,
      apiKeyWorks: ((await auth.api.verifyApiKey({ body: { key: apiKey } })) as { valid: boolean }).valid,
      apiKeys: await count(db.select().from(apikey).where(eq(apikey.referenceId, userId))),
      mcpTokens: await count(db.select().from(oauthAccessToken).where(eq(oauthAccessToken.userId, userId))),
      mcpRefresh: await count(db.select().from(oauthRefreshToken).where(eq(oauthRefreshToken.userId, userId))),
      mcpConsents: await count(db.select().from(oauthConsent).where(eq(oauthConsent.userId, userId))),
      mcpApps: await count(db.select().from(oauthClient).where(eq(oauthClient.userId, userId))),
    };
  }

  try {
    // ---- The takeover, end to end -------------------------------------------------------------
    const ownerEmail = `owner@${domain}`;
    const stranger = await passwordAccount(ownerEmail);
    const planted = await setUpEveryWayIn(stranger.id, ownerEmail);
    let confirmNext = "";

    await db.insert(verification).values({ id: cuid(), identifier: `trust-device-${cuid()}`, value: stranger.id, expiresAt: new Date(Date.now() + 86_400_000) });
    await db.insert(llmCredential).values({ id: cuid(), organizationId: planted.organizationId, provider: "openai", kind: "api_key" } as typeof llmCredential.$inferInsert);

    await check("the stranger's ways in all work before the owner proves the address", async () => {
      const w = await waysIn(stranger.id, planted.apiKey);
      assert.deepEqual(
        { ...w },
        { password: 1, linked: 1, passkeys: 1, twoFactor: 1, twoFactorEnabled: true, apiKeyWorks: true, apiKeys: 1, mcpTokens: 1, mcpRefresh: 1, mcpConsents: 1, mcpApps: 1 },
      );
      assert.ok(await sessionFor(stranger.cookie), "first tab");
      assert.ok(await sessionFor(planted.secondTab), "second tab");
      const caller = await resolvePublicCaller(mcpClaims(stranger.id, planted.organizationId, planted.clientId));
      assert.equal(typeof caller, "object", "the MCP app answers");
    });

    await check("the owner's email link from another browser shows the confirm page first and removes nothing (a link scanner)", async () => {
      const link = await emailLinkUrl(ownerEmail);
      for (let i = 0; i < 2; i++) {
        const opened = await request("GET", link);
        assert.equal(opened.status, 302);
        const to = new URL(opened.headers.get("location")!);
        assert.equal(to.pathname, CONFIRM_ADDRESS_PAGE);
        assert.equal(hasSession(opened), false, "no session yet");
        confirmNext = to.searchParams.get("next")!;
      }
      assert.ok(readProofLink(confirmNext), "the page can read the link back");
      assert.equal((await waysIn(stranger.id, planted.apiKey)).passkeys, 1, "nothing removed");
      assert.ok(await sessionFor(stranger.cookie), "the stranger is still in");
      assert.equal((await userRow(stranger.id)).emailVerified, false);
    });

    await check("the confirm page lists what goes and what stays", async () => {
      const report = (await reportUnconfirmedAccount(stranger.id))!;
      assert.equal(report.email, ownerEmail);
      assert.deepEqual(
        { password: report.password, linked: report.linkedSignIns, passkeys: report.passkeys, twoFactor: report.twoFactor, apiKeys: report.apiKeys, apps: report.connectedApps },
        { password: true, linked: 1, passkeys: 1, twoFactor: true, apiKeys: 1, apps: 1 },
      );
      assert.ok(report.sessions >= 2, "both tabs");
      assert.deepEqual(report.invitationsSent.map((i) => i.email), [`accomplice@${domain}`]);
      assert.equal(report.organizations.length, 1);
      assert.equal(report.setUp.modelKeys, 1, "the model key the stranger left is named");
    });

    await check("Continue removes every way in and the stranger is out at once, cached cookie and second tab included", async () => {
      const result = await proveAddress(confirmNext);
      assert.deepEqual(result, { ok: true, next: confirmNext });
      assert.deepEqual(await waysIn(stranger.id, planted.apiKey), {
        password: 0, linked: 0, passkeys: 0, twoFactor: 0, twoFactorEnabled: false, apiKeyWorks: false, apiKeys: 0, mcpTokens: 0, mcpRefresh: 0, mcpConsents: 0, mcpApps: 0,
      });
      assert.equal(await sessionFor(stranger.cookie), null, "the cached cookie is no session");
      assert.equal(await sessionFor(planted.secondTab), null, "neither is the second tab");
      assert.equal(await resolvePublicCaller(mcpClaims(stranger.id, planted.organizationId, planted.clientId)), "revoked", "the MCP app stops");
      const status = (await db.query.invitation.findFirst({ where: eq(invitation.id, planted.invitationId), columns: { status: true } }))!.status;
      assert.equal(status, "cancelled", "the stranger's invitation is cancelled");
      const trusted = await db.select().from(verification).where(and(like(verification.identifier, "trust-device-%"), eq(verification.value, stranger.id)));
      assert.equal(trusted.length, 0, "the trusted device is gone");
      assert.ok(await db.query.organization.findFirst({ where: eq(organization.id, planted.organizationId) }), "the organization stays");
      const recorded = await db.query.event.findFirst({ where: and(eq(event.type, "iam.sign_ins_removed"), eq(event.actorUserId, stranger.id)) });
      assert.ok(recorded, "recorded on Activity");
    });

    await check("the stranger's cookie cannot reach another organization by id or slug, nor make a key", async () => {
      const slug = (await db.query.organization.findFirst({ where: eq(organization.id, planted.organizationId), columns: { slug: true } }))!.slug;
      for (const path of [`/organization/list-invitations?organizationId=${planted.organizationId}`, `/organization/get-full-organization?organizationSlug=${encodeURIComponent(slug)}`]) {
        const r = await request("GET", path, undefined, stranger.cookie);
        assert.equal(r.status, 401, `${path} answered ${r.status}`);
      }
      const key = await request("POST", "/api-key/create", { name: "again" }, planted.secondTab);
      assert.equal(key.status, 401, `api-key/create answered ${key.status}`);
      const pass = await request("POST", "/sign-in/email", { email: ownerEmail, password: PASSWORD });
      assert.notEqual(pass.status, 200, "the old password no longer signs in");
    });

    let ownerCookie = "";
    await check("the link then signs the owner in, with no second-factor challenge, and the address is confirmed", async () => {
      const opened = await request("GET", apiPath(`${ctx.baseURL}${confirmNext.replace(/^\/api\/auth/, "")}`));
      assert.equal(opened.status, 302);
      assert.equal(new URL(opened.headers.get("location")!, ctx.baseURL).pathname, "/dashboard");
      assert.ok(hasSession(opened), "signed in");
      ownerCookie = cookiesOf(opened);
      assert.ok(await sessionFor(ownerCookie));
      assert.equal((await userRow(stranger.id)).emailVerified, true);
    });

    await check("it never runs again: a passkey the owner adds survives the next email link", async () => {
      await db.insert(passkey).values({ id: cuid(), name: "owner's key", publicKey: "pk", userId: stranger.id, credentialID: `cred-${cuid()}`, counter: 0, deviceType: "singleDevice", backedUp: false });
      const opened = await request("GET", await emailLinkUrl(ownerEmail));
      assert.equal(new URL(opened.headers.get("location")!, ctx.baseURL).pathname, "/dashboard", "no confirm page");
      assert.equal((await waysIn(stranger.id, planted.apiKey)).passkeys, 1);
      assert.ok(await sessionFor(ownerCookie), "the owner's first session stays");
    });

    // ---- The confirmation link --------------------------------------------------------------------
    await check("the confirmation link from another browser asks first, then removes and signs in", async () => {
      const email = `confirm@${domain}`;
      const someone = await passwordAccount(email);
      const token = await createEmailVerificationToken(ctx.secret, email);
      const link = `/verify-email?token=${token}&callbackURL=%2Fdashboard`;
      const opened = await request("GET", link);
      const to = new URL(opened.headers.get("location")!);
      assert.equal(to.pathname, CONFIRM_ADDRESS_PAGE);
      assert.ok(await sessionFor(someone.cookie), "nothing removed yet");
      const next = to.searchParams.get("next")!;
      assert.equal((await proveAddress(next)).ok, true);
      assert.equal(await sessionFor(someone.cookie), null);
      const after = await request("GET", link);
      assert.ok(hasSession(after), "signed in");
      assert.equal((await userRow(someone.id)).emailVerified, true);
      assert.equal((await db.select().from(account).where(eq(account.userId, someone.id))).length, 0, "the password is gone");
    });

    await check("the same links in the browser signed in to that account only confirm: password and session stay", async () => {
      for (const kind of ["confirmation", "email"] as const) {
        const email = `same-${kind}@${domain}`;
        const me = await passwordAccount(email);
        const link = kind === "confirmation" ? `/verify-email?token=${await createEmailVerificationToken(ctx.secret, email)}&callbackURL=%2Fdashboard` : await emailLinkUrl(email);
        const opened = await request("GET", link, undefined, me.cookie);
        assert.equal(new URL(opened.headers.get("location")!, ctx.baseURL).pathname, "/dashboard", `${kind}: no confirm page`);
        assert.equal((await userRow(me.id)).emailVerified, true, `${kind}: confirmed`);
        assert.equal((await db.select().from(account).where(eq(account.userId, me.id))).length, 1, `${kind}: password kept`);
        assert.ok(await sessionFor(me.cookie), `${kind}: still signed in`);
      }
    });

    await check("the confirm page's action refuses anything but a sign-in link, and a used link", async () => {
      for (const next of ["https://evil.test/api/auth/magic-link/verify?token=x", "//evil.test/x", "/api/auth/reset-password?token=x", "/dashboard", "/api/auth/magic-link/verify"]) {
        assert.equal(readProofLink(next), null, next);
        assert.equal((await proveAddress(next)).ok, false, next);
      }
      assert.equal((await proveAddress("/api/auth/magic-link/verify?token=not-a-token")).ok, false);
    });

    // ---- Password reset ---------------------------------------------------------------------------
    const logged: string[] = [];
    const realLog = console.log;
    console.log = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
      realLog(...args);
    };
    const resetTokenFor = async (userId: string) =>
      (await db.select().from(verification).where(and(like(verification.identifier, "reset-password:%"), eq(verification.value, userId))))
        .map((r) => r.identifier.replace(/^reset-password:/, ""))
        .pop()!;

    await check("a reset request answers the same for an address with no account, and sends one email a minute", async () => {
      const email = `reset-known@${domain}`;
      await passwordAccount(email);
      const known = await request("POST", "/request-password-reset", { email, redirectTo: "/login/reset-password" });
      const unknown = await request("POST", "/request-password-reset", { email: `nobody-${suffix}@${domain}`, redirectTo: "/login/reset-password" });
      assert.equal(known.status, 200);
      assert.equal(unknown.status, 200);
      assert.deepEqual(await known.json(), await unknown.json());
      await request("POST", "/request-password-reset", { email, redirectTo: "/login/reset-password" });
      const sentTo = () => logged.filter((l) => l.includes(`simulated send to ${email}: Set a new password`)).length;
      assert.equal(sentTo(), 1, "the second request in a minute sends nothing");
      // A minute after the email (though a link was made 0 s ago by someone who keeps asking): sent.
      const id = (await db.query.user.findFirst({ where: eq(user.email, email) }))!.id;
      await db.update(verification).set({ expiresAt: new Date(Date.now() - 1_000) }).where(eq(verification.identifier, `cc-reset-sent:${id}`));
      await request("POST", "/request-password-reset", { email, redirectTo: "/login/reset-password" });
      await request("POST", "/request-password-reset", { email, redirectTo: "/login/reset-password" });
      assert.equal(sentTo(), 2, "someone who keeps asking cannot stop the emails");
    });

    await check("a browser holding an ended session's cookie can still ask for a reset and use the link", async () => {
      const email = `dead-cookie@${domain}`;
      const me = await passwordAccount(email);
      await db.update(user).set({ emailVerified: true }).where(eq(user.id, me.id));
      await db.delete(session).where(eq(session.userId, me.id));
      const asked = await request("POST", "/request-password-reset", { email, redirectTo: "/login/reset-password" }, me.cookie);
      assert.equal(asked.status, 200, `request-password-reset answered ${asked.status}`);
      const token = await resetTokenFor(me.id);
      const link = await request("GET", `/reset-password/${token}?callbackURL=%2Flogin%2Freset-password`, undefined, me.cookie);
      assert.equal(link.status, 302, `the emailed link answered ${link.status}`);
      const saved = await request("POST", "/reset-password", { newPassword: "dead-cookie-passw0rd", token }, me.cookie);
      assert.equal(saved.status, 200, `reset-password answered ${saved.status}`);
    });

    await check("a reset of an unconfirmed account removes every way in, confirms, ends sessions and skips the stranger's second factor", async () => {
      const email = `reset-unconfirmed@${domain}`;
      const someone = await passwordAccount(email);
      const left = await setUpEveryWayIn(someone.id, email);
      await request("POST", "/request-password-reset", { email, redirectTo: "/login/reset-password" });
      const token = await resetTokenFor(someone.id);
      const callback = await request("GET", `/reset-password/${token}?callbackURL=%2Flogin%2Freset-password`);
      assert.equal(callback.status, 302);
      assert.equal(new URL(callback.headers.get("location")!, ctx.baseURL).searchParams.get("token"), token);
      const short = await request("POST", "/reset-password", { newPassword: "short", token });
      assert.equal(short.status, 400, "a password too short is refused");
      assert.equal((await waysIn(someone.id, left.apiKey)).passkeys, 1, "and a refused reset removes nothing");
      assert.equal((await userRow(someone.id)).emailVerified, false);
      const reset = await request("POST", "/reset-password", { newPassword: "a-new-passw0rd", token });
      assert.equal(reset.status, 200, `reset answered ${reset.status}`);
      const w = await waysIn(someone.id, left.apiKey);
      assert.deepEqual({ ...w, password: undefined }, { password: undefined, linked: 0, passkeys: 0, twoFactor: 0, twoFactorEnabled: false, apiKeyWorks: false, apiKeys: 0, mcpTokens: 0, mcpRefresh: 0, mcpConsents: 0, mcpApps: 0 });
      assert.equal(w.password, 1, "the new password");
      assert.equal((await userRow(someone.id)).emailVerified, true);
      assert.equal(await sessionFor(someone.cookie), null);
      assert.equal(await sessionFor(left.secondTab), null);
      const signIn = await request("POST", "/sign-in/email", { email, password: "a-new-passw0rd" });
      assert.equal(signIn.status, 200);
      assert.equal(((await signIn.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect, undefined, "no second factor asked");
      assert.ok(logged.some((l) => l.includes(`simulated send to ${email}: Your ControlClaw password was reset`)), "the notice email");
    });

    await check("a reset of a confirmed account keeps its passkey and two-factor, and ends every session", async () => {
      const email = `reset-confirmed@${domain}`;
      const someone = await passwordAccount(email);
      await db.update(user).set({ emailVerified: true }).where(eq(user.id, someone.id));
      await db.insert(passkey).values({ id: cuid(), name: "k", publicKey: "pk", userId: someone.id, credentialID: `cred-${cuid()}`, counter: 0, deviceType: "singleDevice", backedUp: false });
      await db.insert(twoFactor).values({ id: cuid(), secret: "s", backupCodes: "b", userId: someone.id });
      await db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, someone.id));
      await request("POST", "/request-password-reset", { email, redirectTo: "/login/reset-password" });
      const token = await resetTokenFor(someone.id);
      const reset = await request("POST", "/reset-password", { newPassword: "a-new-passw0rd", token });
      assert.equal(reset.status, 200);
      assert.equal((await db.select().from(passkey).where(eq(passkey.userId, someone.id))).length, 1);
      assert.equal((await db.select().from(twoFactor).where(eq(twoFactor.userId, someone.id))).length, 1);
      assert.equal((await db.select().from(session).where(eq(session.userId, someone.id))).length, 0);
      const signIn = await request("POST", "/sign-in/email", { email, password: "a-new-passw0rd" });
      assert.equal(((await signIn.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect, true, "the second factor is still asked");
      const used = await request("POST", "/reset-password", { newPassword: "another-passw0rd", token });
      assert.equal(used.status, 400, "a reset link works once");
      assert.equal(((await used.json()) as { code?: string }).code, "INVALID_TOKEN");
      assert.equal((await request("POST", "/sign-in/email", { email, password: "another-passw0rd" })).status, 401, "the second reset changed nothing");
    });
    console.log = realLog;

    // ---- What lands between the two removals -----------------------------------------------------
    // Right after the first removal commits, a session (what a sign-in past its password check writes),
    // a passkey, an API key and two-factor are written, as a request the old holder had in flight would
    // write them. The second removal must take them all. These are not an interleave: the rows are
    // written one after another at that point. On Postgres they go through a second connection; on
    // PGlite through the one there is.
    const onPostgres = process.env.DB_DRIVER !== "pglite";
    const { Pool } = await import("pg");
    const other = onPostgres ? new Pool({ connectionString: process.env.POSTGRES_URL, max: 2 }) : null;
    const exec = async (text: string, params: unknown[]) => {
      if (other) return (await other.query(text, params)).rowCount ?? 0;
      // PGlite: the same statement on the app's one connection.
      const { sql: raw } = await import("drizzle-orm");
      const chunks = text.split(/\$\d+/);
      const query = raw.join(chunks.flatMap((c, i) => (i < params.length ? [raw.raw(c), raw`${params[i]}`] : [raw.raw(c)])), raw.raw(""));
      const result = (await db.execute(query)) as unknown as { rows?: unknown[]; affectedRows?: number; rowCount?: number };
      return result.rows?.length ?? result.affectedRows ?? result.rowCount ?? 0;
    };
    const lands = (userId: string) => {
      const ids = { session: `race-${cuid()}`, token: `race-${cuid()}`, passkey: `race-${cuid()}`, apikey: `race-${cuid()}`, twoFactor: `race-${cuid()}` };
      claimTestHooks.afterClaim = async (claimed) => {
        if (claimed !== userId) return;
        const teamId = (await db.query.teamMember.findFirst({ where: eq(teamMember.userId, userId), columns: { teamId: true } }))!.teamId;
        await exec("insert into session (id, token, user_id, expires_at, active_team_id, created_at, updated_at) values ($1, $2, $3, now() + interval '1 day', $4, now(), now())", [ids.session, ids.token, userId, teamId]);
        await exec("insert into passkey (id, public_key, user_id, credential_id, counter, device_type, backed_up) values ($1, 'pk', $2, $3, 0, 'singleDevice', false)", [ids.passkey, userId, `cred-${ids.passkey}`]);
        await exec("insert into apikey (id, key, user_id) values ($1, 'hashed', $2)", [ids.apikey, userId]);
        await exec("insert into two_factor (id, secret, backup_codes, user_id) values ($1, 's', 'b', $2)", [ids.twoFactor, userId]);
        await exec("update \"user\" set two_factor_enabled = true where id = $1", [userId]);
      };
      return ids;
    };
    const count = async (table: string, id: string) => exec(`select 1 from ${table} where id = $1`, [id]);
    const landed = async (ids: { session: string; passkey: string; apikey: string; twoFactor: string }, userId: string) => ({
      session: await count("session", ids.session),
      passkey: await count("passkey", ids.passkey),
      apikey: await count("apikey", ids.apikey),
      twoFactor: await count("two_factor", ids.twoFactor),
      twoFactorEnabled: (await userRow(userId)).twoFactorEnabled ?? false,
    });
    const gone = { session: 0, passkey: 0, apikey: 0, twoFactor: 0, twoFactorEnabled: false };
    const all = { session: 1, passkey: 1, apikey: 1, twoFactor: 1, twoFactorEnabled: true };
    try {
      await check("the second removal takes what landed between the two: email link (two-factor too, so no challenge)", async () => {
        const email = `race-link@${domain}`;
        const s = await passwordAccount(email);
        const ids = lands(s.id);
        const link = await emailLinkUrl(email);
        const next = new URL((await request("GET", link)).headers.get("location")!).searchParams.get("next")!;
        assert.equal((await proveAddress(next)).ok, true);
        assert.deepEqual(await landed(ids, s.id), all, "they landed after the first removal");
        const opened = await request("GET", link);
        assert.equal(new URL(opened.headers.get("location")!, ctx.baseURL).pathname, "/dashboard", "no two-factor page");
        assert.ok(hasSession(opened), "the owner is in");
        assert.deepEqual(await landed(ids, s.id), gone);
        assert.ok(await sessionFor(cookiesOf(opened)), "and stays in");
      });

      await check("the second removal takes what landed between the two: confirmation link", async () => {
        const email = `race-confirm@${domain}`;
        const s = await passwordAccount(email);
        const ids = lands(s.id);
        const link = `/verify-email?token=${await createEmailVerificationToken(ctx.secret, email)}&callbackURL=%2Fdashboard`;
        const next = new URL((await request("GET", link)).headers.get("location")!).searchParams.get("next")!;
        assert.equal((await proveAddress(next)).ok, true);
        assert.deepEqual(await landed(ids, s.id), all);
        const opened = await request("GET", link);
        assert.ok(hasSession(opened));
        assert.deepEqual(await landed(ids, s.id), gone);
        assert.ok(await sessionFor(cookiesOf(opened)));
      });

      await check("the second removal takes what landed between the two: password reset, the new password stays", async () => {
        const email = `race-reset@${domain}`;
        const s = await passwordAccount(email);
        const ids = lands(s.id);
        await request("POST", "/request-password-reset", { email, redirectTo: "/login/reset-password" });
        const saved = await request("POST", "/reset-password", { newPassword: "race-passw0rd-1", token: await resetTokenFor(s.id) });
        assert.equal(saved.status, 200);
        assert.deepEqual(await landed(ids, s.id), gone);
        assert.equal((await request("POST", "/sign-in/email", { email, password: "race-passw0rd-1" })).status, 200, "the new password works");
      });

      await check("a reset with the token in the body and another in the query still removes twice", async () => {
        const email = `race-query@${domain}`;
        const s = await passwordAccount(email);
        const ids = lands(s.id);
        await request("POST", "/request-password-reset", { email, redirectTo: "/login/reset-password" });
        const saved = await request("POST", "/reset-password?token=not-the-token", { newPassword: "race-passw0rd-2", token: await resetTokenFor(s.id) });
        assert.equal(saved.status, 200);
        assert.deepEqual(await landed(ids, s.id), gone);
      });
    } finally {
      claimTestHooks.afterClaim = undefined;
    }

    // ---- A write that checked before the removal and writes after it ------------------------------
    await check("a password sign-in that checked the password before the removal is refused after it", async () => {
      const email = `inflight-signin@${domain}`;
      const s = await passwordAccount(email);
      const link = await emailLinkUrl(email);
      const next = new URL((await request("GET", link)).headers.get("location")!).searchParams.get("next")!;
      // The sign-in has checked the password; the owner presses Continue now, before it writes its session.
      inFlightTestHooks.beforeSessionInsert = async (userId) => {
        if (userId !== s.id) return;
        inFlightTestHooks.beforeSessionInsert = undefined;
        assert.equal((await proveAddress(next)).ok, true);
      };
      try {
        const signIn = await request("POST", "/sign-in/email", { email, password: PASSWORD });
        assert.equal(signIn.status, 401, `the sign-in answered ${signIn.status}`);
        assert.equal(hasSession(signIn), false);
        assert.equal((await db.select().from(session).where(eq(session.userId, s.id))).length, 0, "no session left");
      } finally {
        inFlightTestHooks.beforeSessionInsert = undefined;
      }
    });

    await check("a sign-in with the old password, held across a confirmed account's reset, is refused", async () => {
      const email = `inflight-reset@${domain}`;
      const s = await passwordAccount(email);
      await db.update(user).set({ emailVerified: true }).where(eq(user.id, s.id));
      await request("POST", "/request-password-reset", { email, redirectTo: "/login/reset-password" });
      const token = await resetTokenFor(s.id);
      inFlightTestHooks.beforeSessionInsert = async (userId) => {
        if (userId !== s.id) return;
        inFlightTestHooks.beforeSessionInsert = undefined;
        assert.equal((await request("POST", "/reset-password", { newPassword: "after-reset-passw0rd", token })).status, 200);
      };
      try {
        const signIn = await request("POST", "/sign-in/email", { email, password: PASSWORD });
        assert.equal(signIn.status, 401, `the sign-in answered ${signIn.status}`);
        assert.equal((await db.select().from(session).where(eq(session.userId, s.id))).length, 0, "every device signed out, this one too");
      } finally {
        inFlightTestHooks.beforeSessionInsert = undefined;
      }
    });

    await check("an API key and two-factor made by a session the removal ended are taken back", async () => {
      for (const [path, body] of [
        ["/api-key/create", { name: "late" }],
        ["/two-factor/enable", { password: PASSWORD }],
      ] as const) {
        const email = `inflight-${path.split("/")[1]}@${domain}`;
        const s = await passwordAccount(email);
        const link = await emailLinkUrl(email);
        const next = new URL((await request("GET", link)).headers.get("location")!).searchParams.get("next")!;
        // The write has happened; the removal commits before the request answers.
        inFlightTestHooks.beforeRecheck = async (_path, userId) => {
          if (userId !== s.id) return;
          inFlightTestHooks.beforeRecheck = undefined;
          assert.equal((await proveAddress(next)).ok, true);
        };
        try {
          const made = await request("POST", path, body, s.cookie);
          assert.equal(made.status, 401, `${path} answered ${made.status}`);
          assert.equal((await db.select().from(apikey).where(eq(apikey.referenceId, s.id))).length, 0, `${path}: no API key`);
          assert.equal((await db.select().from(twoFactor).where(eq(twoFactor.userId, s.id))).length, 0, `${path}: no two-factor`);
        } finally {
          inFlightTestHooks.beforeRecheck = undefined;
        }
      }
    });

    // Only the count is raised at that point, as a removal or reset elsewhere would raise it: nothing
    // else is deleted, so what goes is what the undo takes back.
    const raiseOnly = (userId: string, path: string) => {
      inFlightTestHooks.beforeRecheck = async (p, u) => {
        if (u !== userId || p !== path) return;
        inFlightTestHooks.beforeRecheck = undefined;
        await db.transaction((tx) => endedWaysIn(tx, userId));
      };
    };
    const secretOf = (totpURI: string) => new URL(totpURI).searchParams.get("secret")!;

    await check("the undo itself takes back an API key and an unverified two-factor (only the count raised)", async () => {
      const email = `undo-key@${domain}`;
      const s = await passwordAccount(email);
      await db.update(user).set({ emailVerified: true }).where(eq(user.id, s.id));
      try {
        raiseOnly(s.id, "/api-key/create");
        const key = await request("POST", "/api-key/create", { name: "late" }, s.cookie);
        assert.equal(key.status, 401, `/api-key/create answered ${key.status}`);
        assert.equal((await db.select().from(apikey).where(eq(apikey.referenceId, s.id))).length, 0, "the key is taken back");
        // A new sign-in: the refusal above ended that browser's cookie, not the session row.
        const again = cookiesOf(await request("POST", "/sign-in/email", { email, password: PASSWORD }));
        raiseOnly(s.id, "/two-factor/enable");
        const enable = await request("POST", "/two-factor/enable", { password: PASSWORD }, again);
        assert.equal(enable.status, 401, `/two-factor/enable answered ${enable.status}`);
        assert.equal((await db.select().from(twoFactor).where(eq(twoFactor.userId, s.id))).length, 0, "the unverified two-factor is taken back");
      } finally {
        inFlightTestHooks.beforeRecheck = undefined;
      }
    });

    await check("finishing enrolment that a raise lands on is taken back; an enrolled user's two-factor is kept", async () => {
      const email = `undo-totp@${domain}`;
      const s = await passwordAccount(email);
      await db.update(user).set({ emailVerified: true }).where(eq(user.id, s.id));
      try {
        // Enrolment: enable, then the first code with the session. The raise lands: taken back.
        const enabled = (await (await request("POST", "/two-factor/enable", { password: PASSWORD }, s.cookie)).json()) as { totpURI: string };
        raiseOnly(s.id, "/two-factor/verify-totp");
        const first = await request("POST", "/two-factor/verify-totp", { code: totp(secretOf(enabled.totpURI)) }, s.cookie);
        assert.equal(first.status, 401, `enrolment answered ${first.status}`);
        assert.equal((await userRow(s.id)).twoFactorEnabled, false, "not turned on");
        assert.equal((await db.select().from(twoFactor).where(eq(twoFactor.userId, s.id))).length, 0);
        // Enrolled properly, then a code checked with a session while a raise lands: two-factor stays.
        const second = cookiesOf(await request("POST", "/sign-in/email", { email, password: PASSWORD }));
        const again = (await (await request("POST", "/two-factor/enable", { password: PASSWORD }, second)).json()) as { totpURI: string };
        const finished = await request("POST", "/two-factor/verify-totp", { code: totp(secretOf(again.totpURI)) }, second);
        assert.equal(finished.status, 200, `enrolment answered ${finished.status}`);
        assert.equal((await userRow(s.id)).twoFactorEnabled, true);
        const enrolledCookie = cookiesOf(finished);
        raiseOnly(s.id, "/two-factor/verify-totp");
        const check2 = await request("POST", "/two-factor/verify-totp", { code: totp(secretOf(again.totpURI), { offsetSteps: 1 }) }, enrolledCookie);
        assert.equal(check2.status, 401, `the check answered ${check2.status}`);
        assert.equal((await userRow(s.id)).twoFactorEnabled, true, "two-factor stays on");
        assert.equal((await db.select().from(twoFactor).where(eq(twoFactor.userId, s.id))).length, 1, "and its row");
      } finally {
        inFlightTestHooks.beforeRecheck = undefined;
      }
    });

    await check("with two-factor on, a sign-in with the old password held across a reset is refused, not challenged", async () => {
      const email = `inflight-reset-2fa@${domain}`;
      const s = await passwordAccount(email);
      await db.update(user).set({ emailVerified: true, twoFactorEnabled: true }).where(eq(user.id, s.id));
      await db.insert(twoFactor).values({ id: cuid(), secret: "s", backupCodes: "b", userId: s.id });
      await request("POST", "/request-password-reset", { email, redirectTo: "/login/reset-password" });
      const token = await resetTokenFor(s.id);
      inFlightTestHooks.beforeSessionInsert = async (userId) => {
        if (userId !== s.id) return;
        inFlightTestHooks.beforeSessionInsert = undefined;
        assert.equal((await request("POST", "/reset-password", { newPassword: "after-reset-passw0rd", token })).status, 200);
      };
      try {
        const signIn = await request("POST", "/sign-in/email", { email, password: PASSWORD });
        assert.equal(signIn.status, 401, `the sign-in answered ${signIn.status}`);
        const challenges = await db.select().from(verification).where(and(like(verification.identifier, "2fa-%"), eq(verification.value, s.id)));
        assert.equal(challenges.length, 0, "no second-factor challenge left");
        assert.equal((await db.select().from(session).where(eq(session.userId, s.id))).length, 0);
      } finally {
        inFlightTestHooks.beforeSessionInsert = undefined;
      }
    });

    await check("a refused second-factor sign-in leaves no trusted device", async () => {
      const email = `inflight-trust@${domain}`;
      const s = await passwordAccount(email);
      await db.update(user).set({ emailVerified: true }).where(eq(user.id, s.id));
      const enabled = (await auth.api.enableTwoFactor({ body: { password: PASSWORD }, headers: new Headers({ cookie: s.cookie }) })) as { backupCodes: string[] };
      await db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, s.id));
      const signIn = await request("POST", "/sign-in/email", { email, password: PASSWORD });
      raiseOnly(s.id, "/two-factor/verify-backup-code");
      try {
        const finished = await request("POST", "/two-factor/verify-backup-code", { code: enabled.backupCodes[0], trustDevice: true }, cookiesOf(signIn));
        assert.equal(finished.status, 401, `verify-backup-code answered ${finished.status}`);
        const trusted = await db.select().from(verification).where(and(like(verification.identifier, "trust-device-%"), eq(verification.value, s.id)));
        assert.equal(trusted.length, 0, "no trusted device");
        // better-auth set it before the refusal; the refusal sets it again, expired. A browser applies
        // them in order, so the last one is what it keeps.
        const trustCookie = finished.headers.getSetCookie().filter((c) => /trust_device=/.test(c));
        assert.match(trustCookie.at(-1) ?? "", /Max-Age=0/i, "the trust cookie ends expired");
      } finally {
        inFlightTestHooks.beforeRecheck = undefined;
      }
    });

    await check("finishing the second factor after a removal landed is refused (a backup code)", async () => {
      const email = `inflight-2fa@${domain}`;
      const s = await passwordAccount(email);
      const enabled = (await auth.api.enableTwoFactor({ body: { password: PASSWORD }, headers: new Headers({ cookie: s.cookie }) })) as { backupCodes: string[] };
      await db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, s.id));
      const signIn = await request("POST", "/sign-in/email", { email, password: PASSWORD });
      assert.equal(((await signIn.clone().json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect, true, "asked for the second factor");
      const link = await emailLinkUrl(email);
      const next = new URL((await request("GET", link)).headers.get("location")!).searchParams.get("next")!;
      inFlightTestHooks.beforeRecheck = async (path, userId) => {
        if (userId !== s.id || path !== "/two-factor/verify-backup-code") return;
        inFlightTestHooks.beforeRecheck = undefined;
        assert.equal((await proveAddress(next)).ok, true);
      };
      try {
        const finished = await request("POST", "/two-factor/verify-backup-code", { code: enabled.backupCodes[0] }, cookiesOf(signIn));
        assert.equal(finished.status, 401, `verify-backup-code answered ${finished.status}`);
        assert.equal((await db.select().from(session).where(eq(session.userId, s.id))).length, 0, "no session left");
      } finally {
        inFlightTestHooks.beforeRecheck = undefined;
      }
    });

    await check("a second request with the same link cannot sweep away the owner's new session", async () => {
      const email = `twice@${domain}`;
      await passwordAccount(email);
      const link = await emailLinkUrl(email);
      const next = new URL((await request("GET", link)).headers.get("location")!).searchParams.get("next")!;
      assert.equal((await proveAddress(next)).ok, true);
      // The owner's request has its session and is about to sweep; the same link comes in again then
      // (a scanner, a second click) and runs to the end.
      let again: Response | null = null;
      claimTestHooks.beforeSweep = async () => {
        again = await request("GET", link);
      };
      const opened = await request("GET", link);
      claimTestHooks.beforeSweep = undefined;
      assert.ok(hasSession(opened), "the owner is in");
      assert.ok(again && !hasSession(again), "the second request signed nobody in");
      assert.ok(await sessionFor(cookiesOf(opened)), "and the owner's session survives it");
    });

    if (other) {
      await check("Postgres, two connections: a sign-in waits on the removal's lock, then is refused", async () => {
        const email = `inflight-lock@${domain}`;
        const s = await passwordAccount(email);
        const holder = await other.connect();
        let committed = false;
        // The sign-in has checked the password. On another connection the removal takes the account's
        // row and deletes the password and sessions, and commits 400 ms later. The sign-in's session
        // insert has to wait for it.
        inFlightTestHooks.beforeSessionInsert = async (userId) => {
          if (userId !== s.id) return;
          inFlightTestHooks.beforeSessionInsert = undefined;
          await holder.query("begin");
          await holder.query('select id from "user" where id = $1 for update', [s.id]);
          await holder.query("delete from account where user_id = $1", [s.id]);
          await holder.query("delete from session where user_id = $1", [s.id]);
          setTimeout(() => {
            committed = true;
            void holder.query("commit");
          }, 400);
        };
        try {
          const signIn = await request("POST", "/sign-in/email", { email, password: PASSWORD });
          assert.ok(committed, "the sign-in finished after the removal committed");
          assert.equal(signIn.status, 401, `the sign-in answered ${signIn.status}`);
          assert.equal((await db.select().from(session).where(eq(session.userId, s.id))).length, 0, "no session left");
        } finally {
          inFlightTestHooks.beforeSessionInsert = undefined;
          holder.release();
        }
      });
    } else {
      console.log("  (on PGlite the lock interleave is skipped: it needs a second connection)");
    }
    await other?.end();

    // ---- Change and set -------------------------------------------------------------------------
    const asCookie = (cookie: string) => ({ context: { headers: new Headers({ cookie, origin }) } });

    await check("the browser cannot call /change-password directly", async () => {
      const someone = await passwordAccount(`direct@${domain}`);
      const r = await request("POST", "/change-password", { currentPassword: PASSWORD, newPassword: "x-new-passw0rd" }, someone.cookie);
      assert.equal(r.status, 403);
    });

    await check("change password: the wrong current one is refused, the right one signs out other devices only", async () => {
      const email = `change@${domain}`;
      const me = await passwordAccount(email);
      await db.update(user).set({ emailVerified: true }).where(eq(user.id, me.id));
      const other = cookiesOf(await request("POST", "/sign-in/email", { email, password: PASSWORD }));
      await assert.rejects(() => call(passwordRouter.change, { currentPassword: "wrong-one", newPassword: "x-new-passw0rd" }, asCookie(me.cookie)), (e: unknown) => e instanceof ORPCError && /isn’t right/.test(e.message));
      await call(passwordRouter.change, { currentPassword: PASSWORD, newPassword: "x-new-passw0rd" }, asCookie(me.cookie));
      assert.equal(await sessionFor(other), null, "the other device is out");
      assert.ok(await sessionFor(me.cookie), "this one stays signed in");
      const signIn = await request("POST", "/sign-in/email", { email, password: "x-new-passw0rd" });
      assert.equal(signIn.status, 200, "the new password works");
      await assert.rejects(() => call(passwordRouter.set, { newPassword: "y-new-passw0rd" }, asCookie(cookiesOf(signIn))), /has a password already/);
    });

    await check("with two-factor on, changing the password needs a code", async () => {
      const email = `change-2fa@${domain}`;
      const me = await passwordAccount(email);
      await db.update(user).set({ emailVerified: true, twoFactorEnabled: true }).where(eq(user.id, me.id));
      await db.insert(twoFactor).values({ id: cuid(), secret: "s", backupCodes: "b", userId: me.id });
      await assert.rejects(() => call(passwordRouter.change, { currentPassword: PASSWORD, newPassword: "x-new-passw0rd" }, asCookie(me.cookie)), /code/);
      const signIn = await request("POST", "/sign-in/email", { email, password: PASSWORD });
      assert.equal(((await signIn.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect, true, "the old password is unchanged");
    });

    await check("set a password on an account that has none", async () => {
      const email = `nopass@${domain}`;
      const opened = await request("GET", await emailLinkUrl(email));
      const cookie = cookiesOf(opened);
      const id = (await db.query.user.findFirst({ where: eq(user.email, email) }))!.id;
      madeUsers.push(id);
      await call(passwordRouter.set, { newPassword: "z-new-passw0rd" }, asCookie(cookie));
      const signIn = await request("POST", "/sign-in/email", { email, password: "z-new-passw0rd" });
      assert.equal(signIn.status, 200);
      assert.ok(await db.query.event.findFirst({ where: and(eq(event.type, "iam.password.changed"), eq(event.actorUserId, id)) }));
    });
  } finally {
    for (const id of madeUsers) {
      const orgs = await db.select({ id: member.organizationId }).from(member).where(eq(member.userId, id));
      for (const o of orgs) await db.delete(organization).where(eq(organization.id, o.id));
      await db.delete(user).where(eq(user.id, id));
    }
    await db.delete(verification).where(like(verification.value, `%${domain}%`));
  }

  if (fails) {
    console.log(`\n${fails} failed`);
    process.exit(1);
  }
  console.log("\nall passed");
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
