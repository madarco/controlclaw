/**
 * DB-backed test for Google/GitHub sign-in: better-auth's real OAuth callback, with GitHub's three
 * endpoints answered by a fake `fetch`. Covers what `lib/auth.ts` promises about account linking,
 * that a new account goes through the same organization set-up as an email sign-up, and that a
 * second factor is still asked for.
 *
 * GitHub, not Google, because Google's ID token is checked against Google's signing keys. The
 * linking rules do not depend on the provider (no provider is trusted by name), so GitHub covers them.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(auth)/lib/social-sign-in.e2e.test.ts" (needs the local Postgres)
 */
import assert from "node:assert/strict";
import { and, eq, inArray, like } from "drizzle-orm";

// Dummy credentials, set before lib/auth.ts reads them. The provider is never really called.
process.env.GITHUB_CLIENT_ID = "test-github-client";
process.env.GITHUB_CLIENT_SECRET = "test-github-secret";

type GithubEmail = { email: string; primary: boolean; verified: boolean };
let githubUser: { id: number; login: string; name: string; email: string | null } = { id: 0, login: "", name: "", email: null };
let githubEmails: GithubEmail[] = [];

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  if (url.startsWith("https://github.com/login/oauth/access_token")) {
    return json({ access_token: "gho_test", token_type: "bearer", scope: "read:user,user:email" });
  }
  if (url === "https://api.github.com/user") return json({ ...githubUser, avatar_url: "https://example.com/a.png" });
  if (url === "https://api.github.com/user/emails") return json(githubEmails);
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
  const { account, member, organization, session, user } = await import("@/lib/db/schema/auth");
  const { getOnboardingState } = await import("@/lib/onboarding");

  const ctx = await auth.$context;
  const base = new URL(ctx.baseURL);
  const origin = base.origin;
  const suffix = cuid().slice(0, 8).toLowerCase();
  const domain = `social-${suffix}.test.example.com`;
  let nextGithubId = 9_000_000 + Math.floor(Math.random() * 1_000_000);

  /** Start a GitHub sign-in and come back through the callback, as a browser would. */
  async function signInWithGithub(opts: { email: string; verified: boolean }) {
    githubUser = { id: nextGithubId++, login: `gh-${suffix}`, name: "Jamie Rivera", email: null };
    githubEmails = [{ email: opts.email, primary: true, verified: opts.verified }];

    const start = await auth.handler(
      new Request(`${ctx.baseURL}/sign-in/social`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({
          provider: "github",
          callbackURL: "/dashboard",
          newUserCallbackURL: "/onboarding",
          errorCallbackURL: "/login?provider=github",
        }),
      }),
    );
    assert.equal(start.status, 200, `sign-in/social answered ${start.status}`);
    const { url } = (await start.json()) as { url: string };
    assert.ok(url.startsWith("https://github.com/login/oauth/authorize"), url);
    const state = new URL(url).searchParams.get("state")!;
    const cookies = start.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");

    const callback = await auth.handler(
      new Request(`${ctx.baseURL}/callback/github?code=test-code&state=${encodeURIComponent(state)}`, {
        method: "GET",
        headers: { cookie: cookies },
      }),
    );
    const setCookies = callback.headers.getSetCookie();
    return {
      status: callback.status,
      location: callback.headers.get("location") ?? "",
      sessionCookie: setCookies.some((c) => /session_token=[^;]+/.test(c) && !/Max-Age=0/i.test(c)),
      twoFactorCookie: setCookies.some((c) => /two_factor=[^;]+/.test(c) && !/Max-Age=0/i.test(c)),
    };
  }

  const userByEmail = (email: string) => db.query.user.findFirst({ where: eq(user.email, email) });
  const githubAccounts = (userId: string) =>
    db.select().from(account).where(and(eq(account.userId, userId), eq(account.providerId, "github")));

  async function makeLocalUser(email: string, opts: { emailVerified: boolean; twoFactorEnabled?: boolean }) {
    const id = `test-user-social-${cuid().slice(0, 10)}`;
    await db.insert(user).values({
      id,
      name: "Existing",
      email,
      emailVerified: opts.emailVerified,
      twoFactorEnabled: opts.twoFactorEnabled ?? false,
    });
    // A password account, as an email/password sign-up leaves behind.
    await db.insert(account).values({ id: cuid(), userId: id, accountId: id, providerId: "credential", password: "x" });
    return id;
  }

  try {
    await check("a new verified GitHub email gets an account, an organization, and goes to onboarding", async () => {
      const email = `new@${domain}`;
      const result = await signInWithGithub({ email, verified: true });
      assert.equal(result.status, 302);
      assert.equal(new URL(result.location, origin).pathname, "/onboarding");
      assert.ok(result.sessionCookie, "no session cookie");

      const row = await userByEmail(email);
      assert.ok(row, "no user row");
      assert.equal(row.emailVerified, true);
      assert.equal(row.name, "Jamie Rivera");
      assert.equal((await githubAccounts(row.id)).length, 1);

      const membership = await db.query.member.findFirst({ where: eq(member.userId, row.id) });
      assert.ok(membership, "no organization membership");
      assert.equal(membership.role, "owner");
      assert.equal((await getOnboardingState(membership.organizationId))?.status, "pending");
    });

    await check("signing in again with the same GitHub account lands in the same account, at the console", async () => {
      const email = `again@${domain}`;
      await signInWithGithub({ email, verified: true });
      const first = await userByEmail(email);
      // Same GitHub id as the first round.
      nextGithubId--;
      const second = await signInWithGithub({ email, verified: true });
      assert.equal(new URL(second.location, origin).pathname, "/dashboard");
      const users = await db.select({ id: user.id }).from(user).where(eq(user.email, email));
      assert.equal(users.length, 1);
      assert.equal(users[0].id, first!.id);
    });

    await check("an existing account with a confirmed email gets GitHub added to it, not a second account", async () => {
      const email = `linked@${domain}`;
      const id = await makeLocalUser(email, { emailVerified: true });
      const result = await signInWithGithub({ email, verified: true });
      assert.equal(new URL(result.location, origin).pathname, "/dashboard");
      assert.ok(result.sessionCookie, "no session cookie");
      const users = await db.select({ id: user.id }).from(user).where(eq(user.email, email));
      assert.deepEqual(
        users.map((u) => u.id),
        [id],
      );
      assert.equal((await githubAccounts(id)).length, 1);
      // The name we have is kept: the provider's never overwrites it.
      assert.equal((await userByEmail(email))!.name, "Existing");
    });

    await check("an existing account whose email is not confirmed is NOT linked (pre-registered address)", async () => {
      const email = `unconfirmed@${domain}`;
      const id = await makeLocalUser(email, { emailVerified: false });
      const result = await signInWithGithub({ email, verified: true });
      const target = new URL(result.location, origin);
      assert.equal(target.pathname, "/login");
      assert.equal(target.searchParams.get("error"), "account_not_linked");
      assert.equal(target.searchParams.get("provider"), "github");
      assert.ok(!result.sessionCookie, "a session was issued");
      assert.equal((await githubAccounts(id)).length, 0);
    });

    await check("an unverified GitHub email is refused: no account is made, none is linked", async () => {
      const fresh = `unverified-new@${domain}`;
      const refused = await signInWithGithub({ email: fresh, verified: false });
      assert.equal(new URL(refused.location, origin).searchParams.get("error"), "unable_to_get_user_info");
      assert.equal(await userByEmail(fresh), undefined);

      const existing = `unverified-existing@${domain}`;
      const id = await makeLocalUser(existing, { emailVerified: true });
      const refusedLink = await signInWithGithub({ email: existing, verified: false });
      assert.equal(new URL(refusedLink.location, origin).searchParams.get("error"), "unable_to_get_user_info");
      assert.ok(!refusedLink.sessionCookie, "a session was issued");
      assert.equal((await githubAccounts(id)).length, 0);
    });

    await check("an account with two-factor on is sent to the challenge, with no session", async () => {
      const email = `twofactor@${domain}`;
      const id = await makeLocalUser(email, { emailVerified: true, twoFactorEnabled: true });
      const result = await signInWithGithub({ email, verified: true });
      assert.equal(new URL(result.location, origin).pathname, "/login/two-factor");
      assert.ok(!result.sessionCookie, "a session cookie was issued before the second factor");
      assert.ok(result.twoFactorCookie, "no pending challenge");
      const sessions = await db.select({ id: session.id }).from(session).where(eq(session.userId, id));
      assert.equal(sessions.length, 0, "the session row was left behind");
    });
  } finally {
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
