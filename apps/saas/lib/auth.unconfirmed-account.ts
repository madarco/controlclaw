import "server-only";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { createHash } from "crypto";
import { jwtVerify } from "jose";
import { and, count, eq, gt, like, ne, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { account, apikey, invitation, member, organization, passkey, session, twoFactor, user, verification } from "@/lib/db/schema/auth";
import { oauthAccessToken, oauthClient, oauthConsent, oauthRefreshToken } from "@/lib/db/schema/oauth";
import { vm } from "@/lib/db/schema/vm";
import { llmCredential } from "@/lib/db/schema/llm";
import { channelConnection } from "@/lib/db/schema/channels";
import { sshGrant } from "@/lib/db/schema/ssh";
import { connectorConnection } from "@/lib/db/schema/connectors";
import { emit } from "@/lib/events";
import { banActive } from "@/lib/user-ban.server";
import type { UnconfirmedAccountReport, WaysIn } from "./auth.unconfirmed-account.shared";
import { CONFIRM_ADDRESS_PAGE } from "./token-pages";
import { endedWaysIn } from "./auth.in-flight";
import { ownPageRedirect } from "./console-browser";

export type { UnconfirmedAccountReport, WaysIn };

/**
 * An account whose email was never confirmed, and the first time somebody proves the address
 * (docs/features/sign-in.md, "An address somebody else signed up with").
 *
 * Sign-up does not confirm the address (`requireEmailVerification` stays false). So anybody can sign
 * up with a password for another person's address, and add a passkey, two-factor, API keys and
 * connected apps. The address's owner proves it later with an email link, the confirmation link, or
 * a password reset. That first proof removes every way into the account that was added before it:
 * the password and linked sign-ins, passkeys, two-factor and its backup codes, API keys, MCP tokens,
 * consents and the apps the account registered, every session, and the invitations the account sent
 * that are still pending. Then the address counts as confirmed, so this never runs again.
 *
 * Organizations, agents, billing and data stay (see `docs/features/sign-in.md`).
 *
 * How each proof gets here:
 * - An email link or the confirmation link, opened in a browser that is not signed in to the account,
 *   first shows `/login/confirm-address`, which says what will be removed. A link scanner that fetches
 *   the URL removes nothing; a person pressing Continue does (`proveAddress`). The link then signs in
 *   as usual, and better-auth confirms the address.
 * - The same links, opened in a browser signed in to that same account, only confirm the address:
 *   whoever is signed in there also holds the inbox.
 * - A password reset is a form a person submits, so it removes them at once and confirms the address.
 * - Google and GitHub are refused for an unconfirmed account (`requireLocalEmailVerified`), and the
 *   page asks for an email link first.
 *
 * Nothing here asks for the second factor: it is one of the things removed, and it may be a stranger's.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const rows = (result: unknown[]) => result.length;

/**
 * Every way into the account but `keepSessionId`: the password and linked sign-ins, passkeys,
 * two-factor and its backup codes (and a challenge in progress, and trusted devices), API keys, MCP
 * access and refresh tokens, consents and the OAuth apps the account registered that nobody else
 * uses, and its other sessions (last). `keepPassword` keeps the password (a reset that just set it).
 *
 * Takes effect at once everywhere: the console and every better-auth endpoint read the session row
 * (`customSession` in `lib/auth.ts`, `lib/auth.live-session.ts`), the MCP server reads the consent on
 * every call (`lib/mcp/caller.ts`), and an API key is checked against its row.
 */
export async function removeWaysIn(tx: Tx, userId: string, keepSessionId: string | null, options: { keepPassword?: boolean } = {}): Promise<WaysIn> {
  // Holding the account's row: a sign-in, passkey or API key being written waits for this to commit,
  // then sees the raised count and takes itself back (`lib/auth.in-flight.ts`).
  await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for("update");
  const accounts = await tx
    .delete(account)
    .where(options.keepPassword ? and(eq(account.userId, userId), ne(account.providerId, "credential")) : eq(account.userId, userId))
    .returning({ providerId: account.providerId });
  const passkeys = await tx.delete(passkey).where(eq(passkey.userId, userId)).returning({ id: passkey.id });
  const factors = await tx.delete(twoFactor).where(eq(twoFactor.userId, userId)).returning({ id: twoFactor.id });
  const [flag] = await tx.select({ on: user.twoFactorEnabled }).from(user).where(eq(user.id, userId));
  await tx.update(user).set({ twoFactorEnabled: false }).where(eq(user.id, userId));
  // A second-factor challenge started with the old password (`2fa-<random>`, its value the user id).
  await tx.delete(verification).where(and(like(verification.identifier, "2fa-%"), eq(verification.value, userId)));
  // A device trusted at a second-factor sign-in (`trust-device-<random>`, its value the user id): it
  // would let the old holder skip the owner's new two-factor if they ever learned the new password.
  await tx.delete(verification).where(and(like(verification.identifier, "trust-device-%"), eq(verification.value, userId)));
  const keys = await tx.delete(apikey).where(eq(apikey.referenceId, userId)).returning({ id: apikey.id });
  await tx.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, userId));
  await tx.delete(oauthRefreshToken).where(eq(oauthRefreshToken.userId, userId));
  const consents = await tx.delete(oauthConsent).where(eq(oauthConsent.userId, userId)).returning({ id: oauthConsent.id });
  // The apps it registered, unless somebody else still uses one (their consent or tokens).
  await tx.delete(oauthClient).where(
    and(
      eq(oauthClient.userId, userId),
      sql`not exists (select 1 from ${oauthConsent} where ${oauthConsent.clientId} = ${oauthClient.clientId})`,
      sql`not exists (select 1 from ${oauthAccessToken} where ${oauthAccessToken.clientId} = ${oauthClient.clientId})`,
      sql`not exists (select 1 from ${oauthRefreshToken} where ${oauthRefreshToken.clientId} = ${oauthClient.clientId})`,
    ),
  );
  const sessions = await tx
    .delete(session)
    .where(keepSessionId ? and(eq(session.userId, userId), ne(session.id, keepSessionId)) : eq(session.userId, userId))
    .returning({ id: session.id });
  // Last, so its time is as close to the commit as it can be (`lib/auth.in-flight.ts`).
  await endedWaysIn(tx, userId);
  return {
    password: accounts.some((a) => a.providerId === "credential"),
    linkedSignIns: accounts.filter((a) => a.providerId !== "credential").length,
    passkeys: rows(passkeys),
    twoFactor: Boolean(flag?.on) || factors.length > 0,
    apiKeys: rows(keys),
    connectedApps: rows(consents),
    sessions: rows(sessions),
  };
}

/** What an unconfirmed account holds now, for the page that asks before removing it. */
export async function reportUnconfirmedAccount(userId: string): Promise<UnconfirmedAccountReport | null> {
  const row = await db.query.user.findFirst({ where: eq(user.id, userId), columns: { email: true, emailVerified: true, twoFactorEnabled: true } });
  if (!row || row.emailVerified) return null;
  const tally = async (query: Promise<{ n: number }[]>) => (await query)[0]?.n ?? 0;
  const [accounts, passkeys, factors, keys, consents, sessions, invitationsSent, memberships] = await Promise.all([
    db.select({ providerId: account.providerId }).from(account).where(eq(account.userId, userId)),
    tally(db.select({ n: count() }).from(passkey).where(eq(passkey.userId, userId))),
    tally(db.select({ n: count() }).from(twoFactor).where(eq(twoFactor.userId, userId))),
    tally(db.select({ n: count() }).from(apikey).where(eq(apikey.referenceId, userId))),
    tally(db.select({ n: count() }).from(oauthConsent).where(eq(oauthConsent.userId, userId))),
    tally(db.select({ n: count() }).from(session).where(eq(session.userId, userId))),
    db
      .select({ email: invitation.email, organizationName: organization.name })
      .from(invitation)
      .innerJoin(organization, eq(organization.id, invitation.organizationId))
      .where(and(eq(invitation.inviterId, userId), eq(invitation.status, "pending")))
      .orderBy(invitation.createdAt)
      .limit(50),
    db
      .select({
        name: organization.name,
        otherMembers: sql<number>`(select count(*) from ${member} m2 where m2.organization_id = ${organization.id} and m2.user_id <> ${userId})`.mapWith(Number),
      })
      .from(member)
      .innerJoin(organization, eq(organization.id, member.organizationId))
      .where(eq(member.userId, userId))
      .orderBy(member.createdAt)
      .limit(50),
  ]);
  const inOrganizations = sql`(select ${member.organizationId} from ${member} where ${member.userId} = ${userId})`;
  const [agents, modelKeys, channels, sshKeys, integrations] = await Promise.all([
    tally(db.select({ n: count() }).from(vm).where(and(sql`${vm.organizationId} in ${inOrganizations}`, eq(vm.role, "openclaw"), ne(vm.status, "deleting")))),
    tally(db.select({ n: count() }).from(llmCredential).where(sql`${llmCredential.organizationId} in ${inOrganizations}`)),
    tally(db.select({ n: count() }).from(channelConnection).where(sql`${channelConnection.organizationId} in ${inOrganizations}`)),
    tally(db.select({ n: count() }).from(sshGrant).where(sql`${sshGrant.organizationId} in ${inOrganizations}`)),
    tally(db.select({ n: count() }).from(connectorConnection).where(sql`${connectorConnection.organizationId} in ${inOrganizations}`)),
  ]);
  return {
    email: row.email,
    setUp: { agents, modelKeys, channels, sshKeys, integrations },
    password: accounts.some((a) => a.providerId === "credential"),
    linkedSignIns: accounts.filter((a) => a.providerId !== "credential").length,
    passkeys,
    twoFactor: Boolean(row.twoFactorEnabled) || factors > 0,
    apiKeys: keys,
    connectedApps: consents,
    sessions,
    invitationsSent,
    organizations: memberships,
  };
}

export type ClaimResult = WaysIn & { invitationsCancelled: number };

/** A person confirmed on `/login/confirm-address`; the link they came with may now sign them in. */
const PROVEN_PREFIX = "cc-address-proven:";
const PROVEN_LIFETIME_MS = 10 * 60 * 1000;

/**
 * Remove every way into an unconfirmed account (see the top of this file). Under a row lock on the
 * account, so two proofs at once remove once. Returns null when the address is already confirmed:
 * then nothing is removed, ever.
 *
 * `confirm`: a password reset confirms the address here. An email link or the confirmation link
 * leaves that to better-auth, which then signs the person in; until then a marker lets that link
 * through without asking again.
 */
export async function claimUnconfirmedAccount(
  userId: string,
  how: "email_link" | "confirmation_link" | "password_reset",
  /** The link's token: only that link is let through afterwards. */
  token?: string,
): Promise<ClaimResult | null> {
  const confirm = how === "password_reset";
  const result = await db.transaction(async (tx) => {
    const [row] = await tx.select({ emailVerified: user.emailVerified }).from(user).where(eq(user.id, userId)).for("update");
    if (!row || row.emailVerified) return null;
    const removed = await removeWaysIn(tx, userId, null);
    const cancelled = await tx
      .update(invitation)
      .set({ status: "cancelled" })
      .where(and(eq(invitation.inviterId, userId), eq(invitation.status, "pending")))
      .returning({ id: invitation.id });
    if (confirm) {
      await tx.update(user).set({ emailVerified: true }).where(eq(user.id, userId));
    } else {
      await tx.delete(verification).where(eq(verification.identifier, PROVEN_PREFIX + userId));
      await tx.insert(verification).values({ id: cuid(), identifier: PROVEN_PREFIX + userId, value: tokenHash(token ?? ""), expiresAt: new Date(Date.now() + PROVEN_LIFETIME_MS) });
    }
    return { ...removed, invitationsCancelled: cancelled.length };
  });
  if (result) await recordClaim(userId, how, result);
  if (result && claimTestHooks.afterClaim) await claimTestHooks.afterClaim(userId);
  return result;
}

const tokenHash = (token: string) => createHash("sha256").update(token).digest("base64url");

/** Whether a person confirmed this link on the page a moment ago; used once. */
async function provenJustNow(userId: string, token: string): Promise<boolean> {
  const used = await db
    .delete(verification)
    .where(and(eq(verification.identifier, PROVEN_PREFIX + userId), eq(verification.value, tokenHash(token)), gt(verification.expiresAt, new Date())))
    .returning({ id: verification.id });
  return used.length > 0;
}

/**
 * The record: an `iam.sign_ins_removed` row on the Activity of every organization the account is in,
 * and, for us to look at, an operator event for each one somebody else is in too (a stranger may
 * have invited them).
 */
async function recordClaim(userId: string, how: string, removed: ClaimResult): Promise<void> {
  try {
    const memberships = await db
      .select({
        organizationId: member.organizationId,
        otherMembers: sql<number>`(select count(*) from ${member} m2 where m2.organization_id = ${member.organizationId} and m2.user_id <> ${userId})`.mapWith(Number),
      })
      .from(member)
      .where(eq(member.userId, userId));
    const payload = { how, ...removed };
    for (const m of memberships) {
      await emit({ type: "iam.sign_ins_removed", organizationId: m.organizationId, actorUserId: userId, payload });
      if (m.otherMembers > 0 || removed.invitationsCancelled > 0) {
        await emit({ type: "admin.unconfirmed_account_claimed", organizationId: m.organizationId, actorUserId: userId, payload: { ...payload, otherMembers: m.otherMembers } });
      }
    }
    if (memberships.length === 0) await emit({ type: "iam.sign_ins_removed", organizationId: null, actorUserId: userId, payload });
  } catch (error) {
    // The removal stands; only its record failed.
    console.error("[unconfirmed-account] could not record the removal", { userId, error });
  }
}

/** The two links that prove an address by being opened. */
export type ProofLinkKind = "email_link" | "confirmation_link";

/** What better-auth needs to read a token: its secret and its verification store. */
type TokenContext = {
  secret: string;
  internalAdapter: { findVerificationValue(identifier: string): Promise<{ value: string; expiresAt: Date } | null> };
};

export type AccountBehindToken = { userId: string; email: string; emailVerified: boolean; banned: boolean };

async function accountByEmail(email: string): Promise<AccountBehindToken | null> {
  const row = await db.query.user.findFirst({
    where: eq(user.email, email.toLowerCase()),
    columns: { id: true, email: true, emailVerified: true, banned: true, banExpires: true },
  });
  return row ? { userId: row.id, email: row.email, emailVerified: row.emailVerified, banned: banActive(row) } : null;
}

/**
 * The account a link's token would sign in to, while the token is still good. Reads it as the
 * endpoint does: the magic-link plugin stores its token as it is (`storeToken: "plain"`, the
 * default), and the confirmation link is a JWT signed with the auth secret. A confirmation link that
 * changes the address (`updateTo`) is not a proof of this one.
 */
export async function accountBehindLink(context: TokenContext, kind: ProofLinkKind, token: string): Promise<AccountBehindToken | null> {
  if (!token) return null;
  if (kind === "email_link") {
    const stored = await context.internalAdapter.findVerificationValue(`magic-link:${token}`);
    if (!stored || stored.expiresAt < new Date()) return null;
    try {
      const email = (JSON.parse(stored.value) as { email?: unknown }).email;
      return typeof email === "string" ? await accountByEmail(email) : null;
    } catch {
      return null;
    }
  }
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(context.secret), { algorithms: ["HS256"] });
    if (typeof payload.email !== "string" || payload.updateTo) return null;
    return await accountByEmail(payload.email);
  } catch {
    return null;
  }
}

/** The account a password reset token belongs to, while the token is still good. */
export async function accountBehindResetToken(context: TokenContext, token: string): Promise<AccountBehindToken | null> {
  if (!token) return null;
  const stored = await context.internalAdapter.findVerificationValue(`reset-password:${token}`);
  if (!stored || stored.expiresAt < new Date()) return null;
  const row = await db.query.user.findFirst({
    where: eq(user.id, stored.value),
    columns: { id: true, email: true, emailVerified: true, banned: true, banExpires: true },
  });
  return row ? { userId: row.id, email: row.email, emailVerified: row.emailVerified, banned: banActive(row) } : null;
}

export { CONFIRM_ADDRESS_PAGE };

/** Which link a `next` address is, from the auth base path, and its token. Anything else is null. */
export function readProofLink(next: string | null | undefined, basePath = "/api/auth"): { kind: ProofLinkKind; token: string; next: string } | null {
  if (!next || !next.startsWith("/") || next.startsWith("//") || /[\u0000-\u001F\u007F\\]/.test(next)) return null;
  let url: URL;
  try {
    url = new URL(next, "https://console.invalid");
  } catch {
    return null;
  }
  if (url.origin !== "https://console.invalid") return null;
  const kind = url.pathname === `${basePath}/magic-link/verify` ? "email_link" : url.pathname === `${basePath}/verify-email` ? "confirmation_link" : null;
  const token = url.searchParams.get("token");
  if (!kind || !token) return null;
  return { kind, token, next: url.pathname + url.search };
}

type AuthMiddlewareContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/** Whether this request carries a live session of this same account. */
async function signedInAs(ctx: AuthMiddlewareContext, userId: string): Promise<boolean> {
  try {
    const token = await ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret);
    if (!token) return false;
    const found = await ctx.context.internalAdapter.findSession(token);
    return !!found && found.session.userId === userId && found.session.expiresAt > new Date();
  } catch {
    return false;
  }
}

const LINK_PATHS: Record<string, ProofLinkKind> = { "/magic-link/verify": "email_link", "/verify-email": "confirmation_link" };

export function unconfirmedAccountProof(): BetterAuthPlugin {
  return {
    id: "unconfirmed-account-proof",
    hooks: {
      before: [
        {
          matcher: (context) => !!context.path && context.path in LINK_PATHS,
          handler: createAuthMiddleware(async (ctx) => {
            const kind = LINK_PATHS[ctx.path!];
            const token = typeof ctx.query?.token === "string" ? ctx.query.token : "";
            const target = await accountBehindLink(ctx.context, kind, token);
            if (!target || target.emailVerified || target.banned) return;
            if (await signedInAs(ctx, target.userId)) {
              // The person signed in here holds the inbox too: confirm, remove nothing. For an email
              // link this also stops better-auth's own removal of the password and sessions.
              if (kind === "email_link") await db.update(user).set({ emailVerified: true }).where(eq(user.id, target.userId));
              return;
            }
            if (await provenJustNow(target.userId, token)) {
              // Once now, so the endpoint starts clean (a two-factor turned on in between would
              // otherwise send the owner to a challenge they cannot pass), and once more after it.
              await sweepAgain(target.userId, null, false);
              sweepWhenDone(ctx, target.userId);
              return;
            }
            // Our own server code, with no browser behind it: nothing to show a page to.
            if (!ctx.request) {
              if (await claimUnconfirmedAccount(target.userId, kind, token)) {
                await provenJustNow(target.userId, token);
                sweepWhenDone(ctx, target.userId);
              }
              return;
            }
            const here = new URL(ctx.request.url);
            const page = new URL(CONFIRM_ADDRESS_PAGE, ctx.context.baseURL);
            page.searchParams.set("next", here.pathname + here.search);
            throw ctx.redirect(ownPageRedirect(page));
          }),
        },
        {
          matcher: (context) => context.path === "/reset-password",
          handler: createAuthMiddleware(async (ctx) => {
            const body = ctx.body as { newPassword?: unknown } | undefined;
            const token = resetTokenOf(ctx);
            const target = await accountBehindResetToken(ctx.context, token);
            if (!target || target.emailVerified || target.banned) return;
            // Only a reset that will go through removes anything: the endpoint checks the length after
            // this hook, and a refused reset must leave the account as it was.
            const newPassword = typeof body?.newPassword === "string" ? body.newPassword : "";
            const { minPasswordLength = 8, maxPasswordLength = 128 } = ctx.context.options.emailAndPassword ?? {};
            if (newPassword.length < minPasswordLength || newPassword.length > maxPasswordLength) return;
            if (await signedInAs(ctx, target.userId)) {
              await db.update(user).set({ emailVerified: true }).where(eq(user.id, target.userId));
              return;
            }
            // The reset page already said what this removes; the endpoint then sets the new password.
            if (await claimUnconfirmedAccount(target.userId, "password_reset")) sweepWhenDone(ctx, target.userId);
          }),
        },
      ],
      after: [
        {
          matcher: (context) => !!context.path && (context.path in LINK_PATHS || context.path === "/reset-password"),
          handler: createAuthMiddleware(async (ctx) => {
            if (claimTestHooks.beforeSweep && ctx.context.newSession) {
              const hold = claimTestHooks.beforeSweep;
              claimTestHooks.beforeSweep = undefined;
              await hold();
            }
            const userId = takeSweep(ctx);
            if (!userId) return;
            // The owner's own new session stays (an email link or the confirmation link signs them in);
            // a reset keeps the password it just set and signs nobody in.
            const created = ctx.context.newSession;
            const keep = created && created.user.id === userId ? created.session.id : null;
            await sweepAgain(userId, keep, ctx.path === "/reset-password");
          }),
        },
      ],
    },
  };
}

/**
 * The second removal. The first one commits before the owner is in, and a request the old holder had
 * in flight then (a sign-in past its password check, a passkey or an API key being made) can still
 * write its row after that commit. Once the owner is in, nothing new can start without the inbox, so
 * removing everything again here, but the owner's session, ends whatever was in flight.
 */
async function sweepAgain(userId: string, keepSessionId: string | null, keepPassword: boolean): Promise<void> {
  try {
    await db.transaction((tx) => removeWaysIn(tx, userId, keepSessionId, { keepPassword }));
  } catch (error) {
    // The owner is in either way. For us to look at: something written in flight may have stayed.
    console.error("[unconfirmed-account] the second removal failed", { userId, error });
    await emit({ type: "admin.unconfirmed_account_sweep_failed", organizationId: null, actorUserId: userId, payload: { userId, message: String((error as Error)?.message ?? error).slice(0, 300) } }).catch(() => {});
  }
}

/**
 * The reset token as better-auth's `/reset-password` reads it: the body first, then the query. Both
 * hooks read it here, so a request with one token in each cannot claim with one and skip the second
 * removal with the other.
 */
function resetTokenOf(ctx: AuthMiddlewareContext): string {
  const body = ctx.body as { token?: unknown } | undefined;
  if (typeof body?.token === "string" && body.token) return body.token;
  return typeof ctx.query?.token === "string" ? ctx.query.token : "";
}

/**
 * This request claimed an account: its own after hook sweeps again. Keyed by the request, so another
 * request with the same link (a scanner, a second click) cannot take the entry and sweep away the
 * session this one just gave the owner. Our own server calls have no request; they use the context.
 */
const sweeps = new WeakMap<object, string>();

function requestKey(ctx: AuthMiddlewareContext): object {
  return ctx.request ?? ctx.context;
}

function sweepWhenDone(ctx: AuthMiddlewareContext, userId: string): void {
  sweeps.set(requestKey(ctx), userId);
}

function takeSweep(ctx: AuthMiddlewareContext): string | undefined {
  const key = requestKey(ctx);
  const userId = sweeps.get(key);
  sweeps.delete(key);
  return userId;
}

/**
 * For tests only: runs right after a claim commits, before the second removal, to stand in for a
 * request the old holder had in flight. Never set outside tests.
 */
export const claimTestHooks: {
  afterClaim?: (userId: string) => Promise<void>;
  /** Holds the request that signed the owner in, just before its second removal, once. */
  beforeSweep?: () => Promise<void>;
} = {};
