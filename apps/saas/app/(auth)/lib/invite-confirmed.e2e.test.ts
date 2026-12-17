/**
 * Accepting an invitation needs the key from its link (docs/features/organizations.md, "Accepting").
 *
 * The threat: a member of an organization takes a colleague's pending invitation. They can learn
 * its id (owners and admins see it, older events hold some) and can sign up with the colleague's
 * address, but the key is only in the colleague's email. And a stranger who signed up first for an
 * address keeps nothing once the real owner signs in by email link and accepts with the key.
 *
 * Every session check here uses the cookie as a browser sends it, cached copy included: no
 * `disableCookieCache`.
 *
 * Run: set -a; source .env; set +a; npx tsx -r ./scripts/server-only-shim.cjs "app/(auth)/lib/invite-confirmed.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, eq, inArray, like, sql } from "drizzle-orm";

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
  const { account, invitation, member, organization, passkey, session, team, teamMember, twoFactor, user, verification } = await import("@/lib/db/schema/auth");
  const { oauthAccessToken, oauthClient, oauthConsent, oauthRefreshToken } = await import("@/lib/db/schema/oauth");
  const { acceptInvitation, forgetOrganizationReferences, getInvitationWithDetails, InvitationAcceptError, untouchedSignUpOrganization } = await import("./invite-acceptance");
  const { NEEDS_KEY_REASON, SIGNED_OUT_REASON } = await import("./invite-words");
  const { invitationKey } = await import("@/lib/invitation-key.server");
  const { call, ORPCError } = await import("@orpc/server");
  const { createEmailVerificationToken } = await import("better-auth/api");
  const { madeForAnInvitation } = await import("@/lib/auth.made-for-invitation");
  const { orgBilling } = await import("@/lib/db/schema/payments");
  const { orgTemplate } = await import("@/lib/db/schema/templates");
  const { render } = await import("@react-email/components");
  const { InvitationTemplate } = await import("@/lib/emails/invitation");
  const { membersRouter } = await import("@/app/(iam)/lib/members.rpc");
  const { proveAddress } = await import("./unconfirmed-account.actions");
  const { CONFIRM_ADDRESS_PAGE } = await import("@/lib/auth.unconfirmed-account");
  const oauthClients: string[] = [];

  const ctx = await auth.$context;
  const origin = new URL(ctx.baseURL).origin;
  const suffix = cuid().slice(0, 8).toLowerCase();
  const domain = `invite-${suffix}.test.example.com`;
  const ORG = `test-org-invite-${suffix}`;
  const TEAM = `test-team-invite-${suffix}`;
  const OWNER = `test-user-invite-owner-${suffix}`;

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
      .join("; ");
  /** The session as the console sees it from this cookie, cached copy and all. */
  const sessionFor = (cookie: string) => auth.api.getSession({ headers: new Headers({ cookie }) });
  /** The console's own accept, as the invitation page calls it. */
  const acceptAs = (cookie: string, invitationId: string, key: string | null | undefined) =>
    call(membersRouter.accept, { invitationId, key: key ?? undefined }, { context: { headers: new Headers({ cookie, origin }) } });
  const reasonOf = (e: unknown) => (e as { data?: { reason?: unknown } })?.data?.reason;

  /** A password account, as the sign-up form makes it: not confirmed. Then signed in. */
  async function passwordAccount(email: string, password = "passw0rd-123"): Promise<{ id: string; cookie: string }> {
    const up = await request("POST", "/sign-up/email", { email, password, name: "Jamie Rivera" });
    assert.equal(up.status, 200, `sign-up answered ${up.status}`);
    const row = (await db.query.user.findFirst({ where: eq(user.email, email) }))!;
    assert.equal(row.emailVerified, false, "a password sign-up starts unconfirmed");
    const signIn = await request("POST", "/sign-in/email", { email, password });
    assert.equal(signIn.status, 200, "an unconfirmed account can sign in");
    return { id: row.id, cookie: cookiesOf(signIn) };
  }

  /**
   * An email-link sign-in, as the link in the inbox does it: no cookie, another browser. For an
   * unconfirmed account the link first shows the confirm page (lib/auth.unconfirmed-account.ts);
   * the person presses Continue, which removes the account's other ways in, and the link signs in.
   */
  async function emailLinkSignIn(email: string, callbackURL = "/dashboard"): Promise<Response> {
    const sent = await request("POST", "/sign-in/magic-link", { email, callbackURL });
    assert.equal(sent.status, 200);
    const rows = await db.select().from(verification).where(like(verification.value, `%"${email}"%`));
    const token = rows.map((r) => r.identifier).filter((i) => i.startsWith("magic-link:")).pop()!.replace(/^magic-link:/, "");
    const link = `/magic-link/verify?token=${encodeURIComponent(token)}&callbackURL=${encodeURIComponent(callbackURL)}`;
    const opened = await request("GET", link);
    const to = new URL(opened.headers.get("location") ?? "/", origin);
    if (to.pathname !== CONFIRM_ADDRESS_PAGE) return opened;
    assert.equal((await proveAddress(to.searchParams.get("next")!)).ok, true, "Continue on the confirm page");
    return request("GET", link);
  }

  async function invite(email: string, role: "member" | "admin" | "owner"): Promise<string> {
    const id = cuid();
    await db.insert(invitation).values({
      id,
      organizationId: ORG,
      email,
      role,
      teamId: TEAM,
      status: "pending",
      expiresAt: new Date(Date.now() + 86_400_000),
      inviterId: OWNER,
    });
    return id;
  }

  /** Every way into an account a stranger can set up after signing up with a password. */
  async function setUpEveryWayIn(userId: string): Promise<{ apiKey: string }> {
    await db.insert(passkey).values({ id: cuid(), name: "a key", publicKey: "pk", userId, credentialID: `cred-${cuid()}`, counter: 0, deviceType: "singleDevice", backedUp: false });
    await db.insert(twoFactor).values({ id: cuid(), secret: "a-secret", backupCodes: "some-codes", userId });
    await db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, userId));
    const apiKey = ((await auth.api.createApiKey({ body: { userId, name: "a key" } })) as { key: string }).key;
    const clientId = `client-${cuid()}`;
    oauthClients.push(clientId);
    await db.insert(oauthClient).values({ id: cuid(), clientId, userId, redirectUris: ["https://example.test/cb"] } as typeof oauthClient.$inferInsert);
    const now = new Date();
    const later = new Date(Date.now() + 86_400_000);
    await db.insert(oauthRefreshToken).values({ id: cuid(), token: `rt-${cuid()}`, clientId, userId, expiresAt: later, createdAt: now, scopes: ["openid"] } as typeof oauthRefreshToken.$inferInsert);
    await db.insert(oauthAccessToken).values({ id: cuid(), token: `at-${cuid()}`, clientId, userId, expiresAt: later, createdAt: now, scopes: ["openid"] } as typeof oauthAccessToken.$inferInsert);
    await db.insert(oauthConsent).values({ id: cuid(), clientId, userId, scopes: ["openid"], createdAt: now, updatedAt: now } as typeof oauthConsent.$inferInsert);
    return { apiKey };
  }

  /** What is left of each way in. */
  async function waysIn(userId: string, apiKey: string) {
    const rows = async (table: typeof account | typeof passkey | typeof twoFactor | typeof oauthAccessToken | typeof oauthRefreshToken | typeof oauthConsent | typeof oauthClient) =>
      (await db.select().from(table).where(eq((table as typeof account).userId, userId))).length;
    return {
      password: await rows(account),
      passkeys: await rows(passkey),
      twoFactor: await rows(twoFactor),
      twoFactorEnabled: (await db.query.user.findFirst({ where: eq(user.id, userId), columns: { twoFactorEnabled: true } }))?.twoFactorEnabled ?? false,
      apiKeyWorks: ((await auth.api.verifyApiKey({ body: { key: apiKey } })) as { valid: boolean }).valid,
      mcpAccess: await rows(oauthAccessToken),
      mcpRefresh: await rows(oauthRefreshToken),
      mcpConsents: await rows(oauthConsent),
      mcpApps: await rows(oauthClient),
    };
  }

  const membershipIn = (userId: string) =>
    db.query.member.findFirst({ where: and(eq(member.organizationId, ORG), eq(member.userId, userId)), columns: { role: true } });
  const statusOf = async (id: string) => (await db.query.invitation.findFirst({ where: eq(invitation.id, id), columns: { status: true } }))?.status;

  await db.insert(organization).values({ id: ORG, name: "Invite Co", slug: ORG });
  await db.insert(team).values({ id: TEAM, name: "Team", organizationId: ORG });
  await db.insert(user).values({ id: OWNER, name: "Owner", email: `owner@${domain}`, emailVerified: true });
  await db.insert(member).values({ id: cuid(), organizationId: ORG, userId: OWNER, role: "owner" });
  await db.insert(teamMember).values({ id: cuid(), teamId: TEAM, userId: OWNER });

  try {
    // A plain member of the organization, signed in.
    const plain = await passwordAccount(`member@${domain}`);
    await db.update(user).set({ emailVerified: true }).where(eq(user.id, plain.id));
    await db.insert(member).values({ id: cuid(), organizationId: ORG, userId: plain.id, role: "member" });
    await db.insert(teamMember).values({ id: cuid(), teamId: TEAM, userId: plain.id });

    await check("a plain member cannot list the organization's invitations, also naming their own organization's slug", async () => {
      const listed = await request("GET", `/organization/list-invitations?organizationId=${ORG}`, undefined, plain.cookie);
      assert.equal(listed.status, 403, `list-invitations answered ${listed.status}`);
      const own = await db.query.member.findFirst({ where: and(eq(member.userId, plain.id), eq(member.role, "owner")), columns: { organizationId: true } });
      const ownSlug = (await db.query.organization.findFirst({ where: eq(organization.id, own!.organizationId), columns: { slug: true } }))!.slug;
      const mixed = await request("GET", `/organization/list-invitations?organizationSlug=${ownSlug}&organizationId=${ORG}`, undefined, plain.cookie);
      assert.equal(mixed.status, 403, `list-invitations with their own slug answered ${mixed.status}`);
      const ownList = await request("GET", `/organization/list-invitations?organizationId=${own!.organizationId}`, undefined, plain.cookie);
      assert.equal(ownList.status, 200, "their own organization's list still answers");
    });

    await check("a plain member gets the full organization without its invitations, by id and by slug", async () => {
      for (const query of [`organizationId=${ORG}`, `organizationSlug=${ORG}`]) {
        const full = await request("GET", `/organization/get-full-organization?${query}`, undefined, plain.cookie);
        assert.equal(full.status, 200, `get-full-organization (${query}) answered ${full.status}`);
        const body = (await full.json()) as { id: string; members: unknown[]; invitations: unknown[] };
        assert.equal(body.id, ORG);
        assert.ok(body.members.length >= 2, "the members are still there");
        assert.deepEqual(body.invitations, [], "no invitations");
      }
    });

    const cfoEmail = `cfo@${domain}`;
    const cfoInvitation = await invite(cfoEmail, "admin");
    let colleague = { id: "", cookie: "" };

    await check("the takeover: a member signs up as the colleague and has the id, but no key: refused", async () => {
      colleague = await passwordAccount(cfoEmail);
      for (const key of [undefined, "not-the-key", invitationKey("another-invitation", cfoEmail), invitationKey(cfoInvitation, `other@${domain}`)]) {
        await assert.rejects(
          () => acceptAs(colleague.cookie, cfoInvitation, key),
          (e: unknown) => e instanceof ORPCError && reasonOf(e) === NEEDS_KEY_REASON,
          `key ${key === undefined ? "missing" : "wrong"}`,
        );
      }
      assert.equal(await membershipIn(colleague.id), undefined, "joined nothing");
      assert.equal(await statusOf(cfoInvitation), "pending");
    });

    await check("better-auth's own accept, reject and get-invitation are refused for everyone", async () => {
      assert.equal((await request("POST", "/organization/accept-invitation", { invitationId: cfoInvitation }, colleague.cookie)).status, 403);
      assert.equal((await request("POST", "/organization/reject-invitation", { invitationId: cfoInvitation }, colleague.cookie)).status, 403);
      assert.equal((await request("GET", `/organization/get-invitation?id=${cfoInvitation}`, undefined, colleague.cookie)).status, 403);
      assert.equal(await statusOf(cfoInvitation), "pending");
    });

    await check("a mail scanner opening the invitation changes nothing (opening is not accepting)", async () => {
      // The page reads the invitation; the key after `#` never reaches the server.
      const opened = await getInvitationWithDetails(cfoInvitation);
      assert.ok(!("error" in opened));
      assert.equal(await statusOf(cfoInvitation), "pending");
      assert.equal(await membershipIn(colleague.id), undefined);
    });

    await check("an unconfirmed account accepting with the key in its own password session: confirmed, nothing removed", async () => {
      const email = `new@${domain}`;
      const id = await invite(email, "member");
      const person = await passwordAccount(email);
      const joined = await acceptAs(person.cookie, id, invitationKey(id, email));
      assert.equal(joined.signInsRemoved, false);
      assert.equal((await membershipIn(person.id))?.role, "member");
      assert.equal((await db.query.user.findFirst({ where: eq(user.id, person.id), columns: { emailVerified: true } }))?.emailVerified, true, "the key confirmed the address");
      assert.equal((await request("POST", "/sign-in/email", { email, password: "passw0rd-123" })).status, 200, "the password still works");
      assert.ok(await sessionFor(person.cookie), "still signed in");
    });

    await check("an established confirmed customer accepting with the key loses nothing", async () => {
      const email = `customer@${domain}`;
      const person = await passwordAccount(email);
      await db.update(user).set({ emailVerified: true }).where(eq(user.id, person.id));
      const { apiKey } = await setUpEveryWayIn(person.id);
      await db.update(user).set({ twoFactorEnabled: false }).where(eq(user.id, person.id)); // signs in without a code here
      const before = await waysIn(person.id, apiKey);
      const id = await invite(email, "member");
      const joined = await acceptAs(person.cookie, id, invitationKey(id, email));
      assert.equal(joined.signInsRemoved, false);
      assert.deepEqual(await waysIn(person.id, apiKey), before);
      assert.ok(await sessionFor(person.cookie), "still signed in");
    });

    await check("an unconfirmed customer invited by somebody, not accepting, loses nothing (also asking for the link again)", async () => {
      const email = `quiet@${domain}`;
      const person = await passwordAccount(email);
      const { apiKey } = await setUpEveryWayIn(person.id);
      await db.update(user).set({ twoFactorEnabled: false }).where(eq(user.id, person.id));
      const before = await waysIn(person.id, apiKey);
      const id = await invite(email, "admin");
      await call(membersRouter.emailLinkAgain, { invitationId: id }, { context: { headers: new Headers() } });
      assert.equal((await request("POST", "/sign-in/email", { email, password: "passw0rd-123" })).status, 200);
      assert.deepEqual(await waysIn(person.id, apiKey), before);
      assert.ok(await sessionFor(person.cookie), "still signed in");
    });

    // A stranger signs up first for an invited address and sets up every way in. The real invitee
    // signs in by email link and accepts with the key.
    const earlyEmail = `early@${domain}`;
    const earlyInvitation = await invite(earlyEmail, "admin");
    let stranger = { id: "", cookie: "" };
    let strangerKey = "";
    let invitee = "";
    let strangersOrg = "";

    await check("a stranger signs up first with a password, a passkey, two-factor, an API key and an MCP app", async () => {
      stranger = await passwordAccount(earlyEmail);
      strangerKey = (await setUpEveryWayIn(stranger.id)).apiKey;
      strangersOrg = (await db.query.member.findFirst({ where: eq(member.userId, stranger.id), columns: { organizationId: true } }))!.organizationId;
      assert.ok(await sessionFor(stranger.cookie));
    });

    await check("the invitee's email-link sign-in is not asked for the stranger's two-factor", async () => {
      const opened = await emailLinkSignIn(earlyEmail, `/invite/${earlyInvitation}`);
      assert.ok(opened.status < 400, `the email link answered ${opened.status}`);
      const landing = new URL(opened.headers.get("location") ?? "/", origin);
      assert.equal(landing.pathname, `/invite/${earlyInvitation}`, "no two-factor page");
      invitee = cookiesOf(opened);
      assert.match(invitee, /session_token=/);
      assert.equal((await sessionFor(invitee))?.user.id, stranger.id);
    });

    await check("the stranger's cached cookie is dead at once in the console", async () => {
      assert.equal(await sessionFor(stranger.cookie), null, "getSession on the cached cookie");
      await assert.rejects(() => acceptAs(stranger.cookie, earlyInvitation, invitationKey(earlyInvitation, earlyEmail)));
    });

    await check("the stranger's cached cookie cannot add two-factor, a passkey, an API key, change the password or invite itself", async () => {
      for (const [path, body] of [
        ["/two-factor/enable", { password: "passw0rd-123" }],
        ["/two-factor/verify-totp", { code: "123456" }],
        ["/passkey/generate-register-options", undefined],
        ["/api-key/create", { name: "again" }],
        ["/change-password", { currentPassword: "passw0rd-123", newPassword: "another-pass-1" }],
        ["/organization/invite-member", { email: `accomplice@${domain}`, role: "admin", organizationId: ORG }],
      ] as const) {
        const res = await request(body ? "POST" : "GET", path, body, stranger.cookie);
        // `/change-password` is refused to every browser (Settings, Security changes it; lib/auth.password.ts).
        assert.equal(res.status, path === "/change-password" ? 403 : 401, `${path} answered ${res.status}`);
      }
    });

    await check("the invitee accepts with the key: every other way in is gone, their own session stays", async () => {
      const joined = await acceptAs(invitee, earlyInvitation, invitationKey(earlyInvitation, earlyEmail));
      assert.equal(joined.signInsRemoved, true, "the page says so");
      assert.equal((await membershipIn(stranger.id))?.role, "admin");
      assert.deepEqual(await waysIn(stranger.id, strangerKey), {
        password: 0,
        passkeys: 0,
        twoFactor: 0,
        twoFactorEnabled: false,
        apiKeyWorks: false,
        mcpAccess: 0,
        mcpRefresh: 0,
        mcpConsents: 0,
        mcpApps: 0,
      });
      assert.equal((await sessionFor(invitee))?.user.id, stranger.id, "the invitee is still signed in");
      assert.equal((await db.select().from(session).where(eq(session.userId, stranger.id))).length, 1, "one session: theirs");
      assert.equal((await request("POST", "/sign-in/email", { email: earlyEmail, password: "passw0rd-123" })).status >= 400, true, "the password is gone");
    });

    await check("the organization the stranger's sign-up made (empty, no agents) is deleted", async () => {
      assert.equal(await db.query.organization.findFirst({ where: eq(organization.id, strangersOrg), columns: { id: true } }), undefined);
    });

    await check("an email-link session older than an hour accepting removes nothing; an organization shared with others keeps the membership", async () => {
      const email = `later@${domain}`;
      const id = await invite(email, "member");
      const person = await passwordAccount(email);
      // Their own organization, shared with a colleague: never left by an acceptance.
      const own = (await db.query.member.findFirst({ where: eq(member.userId, person.id), columns: { organizationId: true } }))!.organizationId;
      await db.insert(member).values({ id: cuid(), organizationId: own, userId: OWNER, role: "admin" });
      const opened = await emailLinkSignIn(email);
      const cookie = cookiesOf(opened);
      const { apiKey } = await setUpEveryWayIn(person.id); // set up by the owner, after the email link
      await db.update(user).set({ twoFactorEnabled: false }).where(eq(user.id, person.id));
      const before = await waysIn(person.id, apiKey);
      const current = (await sessionFor(cookie))!;
      // An hour on: the marker has run out.
      await db.update(verification).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(verification.identifier, `cc-email-link-made-for-invitation:${current.session.id}`));
      const joined = await acceptAs(cookie, id, invitationKey(id, email));
      assert.equal(joined.signInsRemoved, false);
      assert.deepEqual(await waysIn(person.id, apiKey), before);
      assert.ok(await db.query.member.findFirst({ where: and(eq(member.userId, person.id), eq(member.organizationId, own)) }), "still in their own organization");
    });

    await check("within the hour, an organization shared with others keeps the membership, and only an empty one goes", async () => {
      const email = `shared@${domain}`;
      const id = await invite(email, "member");
      const person = await passwordAccount(email);
      const own = (await db.query.member.findFirst({ where: eq(member.userId, person.id), columns: { organizationId: true } }))!.organizationId;
      await db.insert(member).values({ id: cuid(), organizationId: own, userId: OWNER, role: "admin" });
      const cookie = cookiesOf(await emailLinkSignIn(email));
      const joined = await acceptAs(cookie, id, invitationKey(id, email));
      assert.equal(joined.signInsRemoved, true);
      assert.ok(await db.query.organization.findFirst({ where: eq(organization.id, own) }), "kept: it has another member");
      assert.ok(await db.query.member.findFirst({ where: and(eq(member.userId, person.id), eq(member.organizationId, own)) }), "and the membership stays");
    });

    // An older account whose address was never confirmed is different: the first proof of the
    // address removes every way in and is not challenged (lib/auth.unconfirmed-account.e2e.test.ts).
    await check("A1: an inbox-only attacker against an older confirmed account with two-factor is challenged, and nothing is removed", async () => {
      const email = `older@${domain}`;
      const person = await passwordAccount(email);
      await db.update(user).set({ emailVerified: true }).where(eq(user.id, person.id));
      const { apiKey } = await setUpEveryWayIn(person.id); // two-factor on
      const before = await waysIn(person.id, apiKey);
      // The attacker, holding the inbox only, invites the address from their own organization.
      await invite(email, "member");
      assert.equal(await madeForAnInvitation(person.id), false, "older than every invitation to it");
      const opened = await emailLinkSignIn(email, "/dashboard");
      const landing = new URL(opened.headers.get("location") ?? "/", origin);
      assert.equal(landing.pathname, "/login/two-factor", "asked for the second factor");
      const markers = await db.select().from(verification).where(and(like(verification.identifier, "cc-email-link-made-for-invitation:%"), eq(verification.value, person.id)));
      assert.equal(markers.length, 0, "not marked");
      assert.deepEqual(await waysIn(person.id, apiKey), before);
    });

    await check("B1: a squatter's account confirmed by a link opened without a session still loses everything when the colleague accepts", async () => {
      const email = `b1@${domain}`;
      const id = await invite(email, "admin");
      const squatter = await passwordAccount(email);
      const { apiKey } = await setUpEveryWayIn(squatter.id);
      // The "Verify your email" link the squatter's sign-up sent, opened by the colleague's mail
      // scanner: it now lands on the confirm page and confirms nothing.
      const token = await createEmailVerificationToken(ctx.secret, email);
      const scanned = await request("GET", `/verify-email?token=${encodeURIComponent(token)}`);
      assert.equal(new URL(scanned.headers.get("location") ?? "/", origin).pathname, CONFIRM_ADDRESS_PAGE);
      assert.equal((await db.query.user.findFirst({ where: eq(user.id, squatter.id), columns: { emailVerified: true } }))?.emailVerified, false, "not confirmed by a scanner");
      // Confirmed before that change (a scanner on the old code): the acceptance still covers it.
      await db.update(user).set({ emailVerified: true }).where(eq(user.id, squatter.id));
      assert.equal(await madeForAnInvitation(squatter.id), true, "still made for the invitation");
      // The colleague signs in by email link: no challenge, marked.
      const opened = await emailLinkSignIn(email, `/invite/${id}`);
      assert.equal(new URL(opened.headers.get("location") ?? "/", origin).pathname, `/invite/${id}`, "not asked for the squatter's two-factor");
      const colleague = cookiesOf(opened);
      const joined = await acceptAs(colleague, id, invitationKey(id, email));
      assert.equal(joined.signInsRemoved, true);
      const left = await waysIn(squatter.id, apiKey);
      assert.deepEqual(left, { password: 0, passkeys: 0, twoFactor: 0, twoFactorEnabled: false, apiKeyWorks: false, mcpAccess: 0, mcpRefresh: 0, mcpConsents: 0, mcpApps: 0 });
      assert.ok((await request("POST", "/sign-in/email", { email, password: "passw0rd-123" })).status >= 400, "the squatter's password is gone");
      assert.equal(await sessionFor(squatter.cookie), null);
      assert.equal(await madeForAnInvitation(squatter.id), false, "settled for good");
    });

    await check("a settled account (accepted an invitation) is challenged on a later email link", async () => {
      const email = `settled@${domain}`;
      const id = await invite(email, "member");
      const person = await passwordAccount(email);
      await acceptAs(person.cookie, id, invitationKey(id, email));
      await db.insert(twoFactor).values({ id: cuid(), secret: "s", backupCodes: "c", userId: person.id });
      await db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, person.id));
      await invite(email, "admin"); // somebody invites it again
      const opened = await emailLinkSignIn(email, "/dashboard");
      assert.equal(new URL(opened.headers.get("location") ?? "/", origin).pathname, "/login/two-factor");
    });

    await check("the 30-day cap: an account made for an invitation but older than 30 days is challenged", async () => {
      const email = `capped@${domain}`;
      const id = cuid();
      await db.insert(invitation).values({ id, organizationId: ORG, email, role: "member", teamId: TEAM, status: "pending", expiresAt: new Date(Date.now() + 86_400_000), inviterId: OWNER, createdAt: new Date(Date.now() - 40 * 86_400_000) });
      const person = await passwordAccount(email);
      await db.update(user).set({ createdAt: new Date(Date.now() - 31 * 86_400_000), twoFactorEnabled: true, emailVerified: true }).where(eq(user.id, person.id));
      await db.insert(twoFactor).values({ id: cuid(), secret: "s", backupCodes: "c", userId: person.id });
      assert.equal(await madeForAnInvitation(person.id), false);
      const opened = await emailLinkSignIn(email, "/dashboard");
      assert.equal(new URL(opened.headers.get("location") ?? "/", origin).pathname, "/login/two-factor");
    });

    await check("an older confirmed customer accepting by email link loses nothing, and keeps their organization", async () => {
      const email = `oldcustomer@${domain}`;
      const person = await passwordAccount(email);
      await db.update(user).set({ emailVerified: true }).where(eq(user.id, person.id));
      const { apiKey } = await setUpEveryWayIn(person.id);
      await db.update(user).set({ twoFactorEnabled: false }).where(eq(user.id, person.id));
      const own = (await db.query.member.findFirst({ where: eq(member.userId, person.id), columns: { organizationId: true } }))!.organizationId;
      const id = await invite(email, "member");
      const cookie = cookiesOf(await emailLinkSignIn(email, `/invite/${id}`));
      const before = await waysIn(person.id, apiKey);
      const joined = await acceptAs(cookie, id, invitationKey(id, email));
      assert.equal(joined.signInsRemoved, false);
      assert.deepEqual(await waysIn(person.id, apiKey), before);
      assert.ok(await db.query.organization.findFirst({ where: eq(organization.id, own) }), "their organization is kept");
    });

    await check("the organization-delete guards: a squatter's sign-up organization with free months, a template or any other row of its own is kept", async () => {
      for (const what of ["free months", "a template", "an invitation it sent"] as const) {
        const email = `guard-${what === "a template" ? "tpl" : what === "free months" ? "free" : "sent"}@${domain}`;
        const id = await invite(email, "member");
        const squatter = await passwordAccount(email);
        const own = (await db.query.member.findFirst({ where: eq(member.userId, squatter.id), columns: { organizationId: true } }))!.organizationId;
        if (what === "free months") {
          await db.insert(orgBilling).values({ organizationId: own, complimentaryUntil: new Date(Date.now() + 86_400_000 * 90) } as typeof orgBilling.$inferInsert).onConflictDoUpdate({ target: orgBilling.organizationId, set: { complimentaryUntil: new Date(Date.now() + 86_400_000 * 90) } });
        } else if (what === "a template") {
          await db.insert(orgTemplate).values({ id: `org-${cuid()}`, organizationId: own, name: "Kept", hash: "h", files: [], summary: {} as never });
        } else {
          // A table no list named: anything that points at the organization keeps it.
          await db.insert(invitation).values({ id: cuid(), organizationId: own, email: `friend@${domain}`, role: "member", status: "pending", expiresAt: new Date(Date.now() + 86_400_000), inviterId: squatter.id });
        }
        const cookie = cookiesOf(await emailLinkSignIn(email, `/invite/${id}`));
        const joined = await acceptAs(cookie, id, invitationKey(id, email));
        assert.equal(joined.signInsRemoved, true);
        assert.deepEqual(joined.organizationsDeleted, [], what);
        assert.ok(await db.query.organization.findFirst({ where: eq(organization.id, own) }), `kept with ${what}`);
      }
    });

    await check("the organization check reads the foreign keys as a role that has grants but owns nothing", async () => {
      const email = `role@${domain}`;
      const person = await passwordAccount(email);
      const own = (await db.query.member.findFirst({ where: eq(member.userId, person.id), columns: { organizationId: true } }))!.organizationId;
      const role = `cc_grantee_${suffix}`;
      await db.execute(sql.raw(`create role ${role} nologin`));
      try {
        // One statement per call: PGlite takes no more.
        await db.execute(sql.raw(`grant usage on schema public to ${role}`));
        await db.execute(sql.raw(`grant select on all tables in schema public to ${role}`));
        forgetOrganizationReferences();
        const untouched = await db.transaction(async (tx) => {
          await tx.execute(sql.raw(`set local role ${role}`));
          return untouchedSignUpOrganization(tx, own, 1);
        });
        assert.equal(untouched, true, "an untouched sign-up organization reads as untouched");
        forgetOrganizationReferences();
        await db.insert(invitation).values({ id: cuid(), organizationId: own, email: `someone@${domain}`, role: "member", status: "pending", expiresAt: new Date(Date.now() + 86_400_000), inviterId: person.id });
        const kept = await db.transaction(async (tx) => {
          await tx.execute(sql.raw(`set local role ${role}`));
          return untouchedSignUpOrganization(tx, own, 1);
        });
        assert.equal(kept, false, "a row of its own keeps it, also for that role");
      } finally {
        forgetOrganizationReferences();
        await db.execute(sql.raw(`revoke all on all tables in schema public from ${role}`));
        await db.execute(sql.raw(`revoke usage on schema public from ${role}`));
        await db.execute(sql.raw(`drop role ${role}`));
      }
    });

    await check("another schema's organization table (as neon_auth's in production) is not read, and nothing throws", async () => {
      const email = `schema@${domain}`;
      const id = await invite(email, "member");
      const person = await passwordAccount(email);
      const own = (await db.query.member.findFirst({ where: eq(member.userId, person.id), columns: { organizationId: true } }))!.organizationId;
      const other = `cc_other_${suffix}`;
      await db.execute(sql.raw(`create schema ${other}`));
      await db.execute(sql.raw(`create table ${other}.organization (id text primary key)`));
      await db.execute(sql.raw(`create table ${other}.org_thing (organization_id text references ${other}.organization(id))`));
      try {
        forgetOrganizationReferences();
        assert.equal(await db.transaction((tx) => untouchedSignUpOrganization(tx, own, 1)), true);
        // The whole acceptance, marked: the untouched sign-up organization goes, nothing throws.
        const cookie = cookiesOf(await emailLinkSignIn(email, `/invite/${id}`));
        const joined = await acceptAs(cookie, id, invitationKey(id, email));
        assert.equal(joined.signInsRemoved, true);
        assert.equal(joined.organizationsDeleted.length, 1);
      } finally {
        forgetOrganizationReferences();
        await db.execute(sql.raw(`drop schema ${other} cascade`));
      }
    });

    await check("an MCP app the account registered is kept when somebody else still uses it", async () => {
      const email = `apps@${domain}`;
      const id = await invite(email, "member");
      const squatter = await passwordAccount(email);
      const shared = `client-${cuid()}`;
      const own = `client-${cuid()}`;
      oauthClients.push(shared, own);
      for (const clientId of [shared, own]) {
        await db.insert(oauthClient).values({ id: cuid(), clientId, userId: squatter.id, redirectUris: ["https://example.test/cb"] } as typeof oauthClient.$inferInsert);
      }
      const now = new Date();
      await db.insert(oauthConsent).values({ id: cuid(), clientId: shared, userId: OWNER, scopes: ["openid"], createdAt: now, updatedAt: now } as typeof oauthConsent.$inferInsert);
      const cookie = cookiesOf(await emailLinkSignIn(email, `/invite/${id}`));
      await acceptAs(cookie, id, invitationKey(id, email));
      assert.ok(await db.query.oauthClient.findFirst({ where: eq(oauthClient.clientId, shared) }), "the shared app stays");
      assert.ok(await db.query.oauthConsent.findFirst({ where: eq(oauthConsent.userId, OWNER) }), "and the other person's connection with it");
      assert.equal(await db.query.oauthClient.findFirst({ where: eq(oauthClient.clientId, own) }), undefined, "the app only it used goes");
    });

    await check("the email prints the key as a code, and the pasted code accepts", async () => {
      const email = `pasted@${domain}`;
      const id = await invite(email, "member");
      const key = invitationKey(id, email)!;
      const html = await render(InvitationTemplate({ link: `https://example.test/invite/${id}`, code: key, role: "member", organizationName: "Invite Co" }));
      assert.ok(html.includes(key), "the code is in the email");
      const person = await passwordAccount(email);
      // As pasted, with the spaces a copy from an email brings: trimmed on the server.
      const joined = await acceptAs(person.cookie, id, ` ${key} `);
      assert.equal(joined.alreadyMember, false);
    });

    await check("a dead cookie on MCP's authorize is sent back to sign in, not a 401", async () => {
      const res = await request("GET", `/oauth2/authorize?client_id=x&response_type=code`, undefined, stranger.cookie);
      assert.equal(res.status, 302, `answered ${res.status}`);
      const location = res.headers.get("location") ?? "";
      assert.match(location, /\/oauth2\/authorize\?/);
      assert.match(location, /cc_session_cleared=1/);
      assert.ok(res.headers.getSetCookie().some((c) => /session_token=;|Max-Age=0/i.test(c)), "the dead cookie is cleared");
      // A browser that came back with the same dead cookie is not sent round again.
      const again = await request("GET", new URL(location).pathname.replace(/^\/api\/auth/, "") + new URL(location).search, undefined, stranger.cookie);
      assert.equal(again.status, 401, `the second time answered ${again.status}`);
    });

    await check("a signed-out session is told so", async () => {
      const email = `gone@${domain}`;
      const id = await invite(email, "member");
      const person = await passwordAccount(email);
      await db.delete(session).where(eq(session.userId, person.id));
      await assert.rejects(() => acceptAs(person.cookie, id, invitationKey(id, email)), (e: unknown) => e instanceof ORPCError && (reasonOf(e) === SIGNED_OUT_REASON || e.code === "UNAUTHORIZED"));
      assert.equal(await statusOf(id), "pending");
    });

    await check("an invitation from before links had a key: 'email me the link again' sends it once in ten minutes, and the key accepts", async () => {
      const email = `old@${domain}`;
      const id = await invite(email, "member");
      const person = await passwordAccount(email);
      await assert.rejects(() => acceptAs(person.cookie, id, undefined), (e: unknown) => reasonOf(e) === NEEDS_KEY_REASON);
      const first = await call(membersRouter.emailLinkAgain, { invitationId: id }, { context: { headers: new Headers() } });
      assert.equal(first.delivery, "email");
      const throttle = await db.query.verification.findFirst({ where: eq(verification.identifier, `cc-invitation-link-again:${id}`) });
      assert.ok(throttle, "sent, and noted");
      await call(membersRouter.emailLinkAgain, { invitationId: id }, { context: { headers: new Headers() } });
      const again = await db.query.verification.findFirst({ where: eq(verification.identifier, `cc-invitation-link-again:${id}`) });
      assert.equal(again?.id, throttle.id, "not sent twice in ten minutes");
      // The emailed link carries the key (lib/invitation-key.server.ts), so the invitee accepts.
      const joined = await acceptAs(person.cookie, id, invitationKey(id, email));
      assert.equal(joined.alreadyMember, false);
    });

    await check("'email me the link again' asked many times at once sends once", async () => {
      const id = await invite(`burst@${domain}`, "member");
      await Promise.all(Array.from({ length: 6 }, () => call(membersRouter.emailLinkAgain, { invitationId: id }, { context: { headers: new Headers() } })));
      const rows = await db.select().from(verification).where(eq(verification.identifier, `cc-invitation-link-again:${id}`));
      assert.equal(rows.length, 1);
    });

    await check("'email me the link again' says the same for an invitation that is not open", async () => {
      const answer = await call(membersRouter.emailLinkAgain, { invitationId: `missing-${suffix}` }, { context: { headers: new Headers() } });
      assert.equal(answer.delivery, "email");
    });

    await check("acceptInvitation without the key is refused for a direct call too", async () => {
      const email = `direct@${domain}`;
      const id = await invite(email, "member");
      const person = await passwordAccount(email);
      await assert.rejects(
        () => acceptInvitation(id, { id: person.id }, { key: null, sessionId: "x" }),
        (e: Error) => e instanceof InvitationAcceptError && e.reason === NEEDS_KEY_REASON,
      );
    });
  } finally {
    const ours = await db.select({ id: user.id }).from(user).where(like(user.email, `%@${domain}`));
    const ids = ours.map((u) => u.id);
    const theirOrgs = ids.length ? await db.select({ id: member.organizationId }).from(member).where(inArray(member.userId, ids)) : [];
    const orgIds = [...new Set([ORG, ...theirOrgs.map((o) => o.id)])];
    await db.delete(organization).where(inArray(organization.id, orgIds));
    if (ids.length) await db.delete(user).where(inArray(user.id, ids));
    await db.delete(user).where(eq(user.id, OWNER));
    if (oauthClients.length) await db.delete(oauthClient).where(inArray(oauthClient.clientId, oauthClients));
    await db.delete(verification).where(like(verification.identifier, "cc-invitation-link-again:%"));
  }

  console.log(fails ? `\n${fails} failed` : "\nall passed");
  process.exit(fails ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
