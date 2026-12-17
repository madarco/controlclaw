import "server-only";
import { randomBytes } from "crypto";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";
import { emit } from "@/lib/events";
import { safeRelativePath, TWO_FACTOR_CODE_HEADER } from "./auth.two-factor.shared";
import { emailLinkToAccountMadeForInvitation } from "./auth.made-for-invitation";
import { ownPageRedirect } from "./console-browser";

/**
 * Making the second factor apply to *every* way of signing in, not just the one Better Auth guards
 * on its own.
 *
 * ## The gap
 *
 * `better-auth/plugins/two-factor` hooks sign-in with an `after` hook whose matcher is exactly
 * `/sign-in/email`, `/sign-in/username` and `/sign-in/phone-number`. Every other endpoint that
 * mints a session walks straight past it — and here that includes `/magic-link/verify`, which is
 * how most people sign in to this console, and `/verify-email`, which signs the user in as a side
 * effect of `autoSignInAfterVerification`. A user could turn two-factor on, and then sign in with
 * a link in their inbox and never be asked for a code. Two-factor that one of the two sign-in
 * buttons ignores is not two-factor.
 *
 * ## What this does about it
 *
 * The same thing the plugin does, on the paths it skips: throw away the session that was just
 * created and replace it with a pending challenge. The pieces are deliberately the plugin's own —
 * the `two_factor` cookie, holding a `2fa-<random>` verification identifier, alongside a
 * `2fa-attempts-<identifier>` row that starts at `0`. That is precisely what the plugin's
 * `verifyTwoFactor` reads back, so `/two-factor/verify-totp` and `/two-factor/verify-backup-code`
 * complete these challenges with no changes of their own, including the per-challenge attempt
 * budget and the account lockout.
 *
 * ## Why this matches a list, and not "anything that made a session"
 *
 * An earlier version of this matched by exclusion, on the theory that a sign-in path nobody had
 * thought of should be challenged rather than silently skipped. That was wrong, and badly so:
 * `ctx.context.newSession` does not mean "somebody signed in", it means "the session cookie was
 * written". `setSessionCookie` also runs on `/get-session` when a session is refreshed near its
 * expiry, on `/update-user`, `/change-email`, `/change-password`, on `/organization/set-active`
 * and `/organization/accept-invitation`. Matching all of them meant that saving your own name
 * deleted your session and demanded a code — measured, not theorised.
 *
 * So the paths are listed, and there is a second test underneath the list that does not depend on
 * it being complete: a request that already carried a session cookie for the same user is not
 * somebody signing in, whatever path it arrived on.
 */

/**
 * How long a pending challenge lives. Passed to the plugin as `twoFactorCookieMaxAge` as well, so
 * a challenge raised here and one raised by the plugin expire alike.
 */
export const TWO_FACTOR_CHALLENGE_MAX_AGE_SECONDS = 600;

/** Where a browser gets sent to answer a challenge it was handed mid-navigation. */
export const TWO_FACTOR_PAGE = "/login/two-factor";

/**
 * Every endpoint that can hand a session to somebody who was not signed in a moment ago, and which
 * factor got them there. Adding a new way to sign in means adding it here; `two-factor.test.ts`
 * fails if one of the session-*refreshing* paths creeps in.
 */
const SIGN_IN_PATHS: Record<string, { method: string; secondFactor: string | null; eventType?: string }> = {
  "/sign-in/email": { method: "password", secondFactor: null },
  "/sign-in/username": { method: "username", secondFactor: null },
  "/sign-in/phone-number": { method: "phone", secondFactor: null },
  "/sign-in/social": { method: "social", secondFactor: null },
  "/callback/:id": { method: "social", secondFactor: null },
  "/magic-link/verify": { method: "magic_link", secondFactor: null },
  "/verify-email": { method: "email_verification", secondFactor: null },
  "/two-factor/verify-totp": { method: "two_factor", secondFactor: "totp" },
  "/two-factor/verify-backup-code": { method: "two_factor", secondFactor: "backup_code" },
  "/two-factor/verify-otp": { method: "two_factor", secondFactor: "otp" },
  // A passkey is both factors in one gesture: the authenticator checks the person (PIN,
  // fingerprint, face) before it will release an assertion.
  "/passkey/verify-authentication": { method: "passkey", secondFactor: "passkey" },
  "/passkey/verify-registration": { method: "passkey", secondFactor: "passkey" },
  /**
   * An operator stepping into a customer's account. Recorded under `admin.` rather than `iam.`,
   * because `OPERATOR_ONLY_EVENT_PREFIXES` keeps that namespace out of the customer's own feed —
   * as `iam.sign_in` it would appear there as the *customer* signing in, and on an account with
   * two-factor on it would be flagged as a sign-in that skipped the second factor, which is a
   * phantom compromise report every time support helps somebody.
   */
  "/admin/impersonate-user": { method: "impersonation", secondFactor: null, eventType: "admin.impersonation.started" },
};

/** Exported for the test that keeps this list and the exclusions below honest. */
export const SIGN_IN_PATH_LIST = Object.keys(SIGN_IN_PATHS);

/**
 * Sign-in paths that must NOT be challenged, each for its own reason:
 *
 * - Better Auth's own plugin already ran its hook on the first three and made its decision,
 *   including the "this device is trusted, let them through" case, which must not be second-guessed.
 * - the `/two-factor/verify-*` endpoints mint the session only after a code checked out.
 * - a passkey is both factors at once, so demanding a code after one adds nothing.
 * - `/admin/impersonate-user` is a ControlClaw operator stepping into an account they were already
 *   admitted to under their own second factor. Challenging here would ask the operator for the
 *   *customer's* code, which they do not have and must not have.
 */
const NEVER_CHALLENGED = new Set([
  "/sign-in/email",
  "/sign-in/username",
  "/sign-in/phone-number",
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
  "/two-factor/verify-otp",
  "/passkey/verify-authentication",
  "/passkey/verify-registration",
  "/admin/impersonate-user",
]);

/** Exported so the test can assert every challenged path is one we listed as a sign-in. */
export const CHALLENGED_PATHS = SIGN_IN_PATH_LIST.filter((p) => !NEVER_CHALLENGED.has(p));

/**
 * Paths that *replace* the session of somebody already signed in, rather than creating one for a
 * stranger. Finishing enrolment is the case that matters: `/two-factor/verify-totp` mints a fresh
 * session and deletes the old one in the same breath (`plugins/two-factor/totp`), so by the time a
 * hook runs there is no previous row left to recognise the user by — and without this they would
 * get an activity line saying they had just signed in, which they had not.
 *
 * For these, a session cookie on the request is enough to say "not a sign-in". Everywhere else the
 * cookie has to belong to the *same* user, so that clicking a magic link for a second account while
 * signed in to a first still has to pass the second account's second factor.
 */
const ROTATES_AN_EXISTING_SESSION = new Set([
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
  "/two-factor/verify-otp",
  "/passkey/verify-registration",
]);

/** A user row as the hook sees it: Better Auth's own field plus whatever else is on `user`. */
type MaybeTwoFactorUser = { id: string; twoFactorEnabled?: boolean | null };

/**
 * The context an auth middleware is handed. Derived from `createAuthMiddleware` rather than
 * imported as `GenericEndpointContext`, which lives in `@better-auth/core` — a transitive
 * dependency this app does not declare, and should not start declaring for one type.
 */
type AuthMiddlewareContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

export function secondFactorOnEverySignIn(): BetterAuthPlugin {
  return {
    id: "two-factor-everywhere",
    hooks: {
      after: [
        {
          matcher: (context) => Boolean(context.path && context.path in SIGN_IN_PATHS),
          handler: createAuthMiddleware(async (ctx) => {
            const created = ctx.context.newSession;
            if (!created || !ctx.path) return;

            const user = created.user as MaybeTwoFactorUser;
            if (!user?.id) return;

            /**
             * The test that does not depend on the list above being complete. A request that
             * already carried a session for this same user is somebody renaming themselves,
             * switching organization or refreshing a session — not somebody signing in. Both the
             * challenge and the activity row must stay out of its way.
             */
            const incoming = await incomingSession(ctx);
            if (incoming.userId === user.id) return;
            if (incoming.present && ROTATES_AN_EXISTING_SESSION.has(ctx.path)) return;

            const how = SIGN_IN_PATHS[ctx.path];

            /**
             * An email link signing in to an account made for an invitation (created after one to
             * its address, never accepted one, under 30 days old) is not asked for the second
             * factor: the two-factor may be a squatter's, and the inbox is the person the invitation
             * was for (lib/auth.made-for-invitation.ts). Every other account is challenged.
             */
            const madeForInvitationLink = ctx.path === "/magic-link/verify" && emailLinkToAccountMadeForInvitation(ctx.query?.token);

            if (user.twoFactorEnabled && !NEVER_CHALLENGED.has(ctx.path) && !madeForInvitationLink) {
              await raiseTwoFactorChallenge(ctx, user.id);

              /**
               * How to say "not yet". A browser that navigated here (the magic link in an inbox,
               * the verification link) has to be *sent* somewhere; a `fetch` from our own sign-in
               * form wants the same `twoFactorRedirect` flag the plugin returns, and routes itself.
               *
               * Returning a value from an `after` hook replaces the endpoint's response, and a
               * thrown redirect is caught and used the same way — which is what lets this override
               * the redirect `/magic-link/verify` had already thrown. A call with no HTTP request
               * behind it (`auth.api.*` from a server component) gets the JSON, because there is
               * nothing there that could follow a redirect.
               */
              if (ctx.request?.method === "GET") {
                const callbackURL = readCallbackUrl(ctx);
                const target = new URL(TWO_FACTOR_PAGE, ctx.context.baseURL);
                if (callbackURL) target.searchParams.set("returnUrl", callbackURL);
                throw ctx.redirect(ownPageRedirect(target));
              }
              return ctx.json({ twoFactorRedirect: true });
            }

            // The sign-in stands. Record it, and which factor got them in.
            const session = created.session as { activeOrganizationId?: string | null } | undefined;
            await emit({
              type: how.eventType ?? "iam.sign_in",
              organizationId: session?.activeOrganizationId ?? null,
              actorUserId: user.id,
              payload: {
                method: how.method,
                secondFactor: how.secondFactor,
                // The interesting case for a reader: an account that has two-factor on, signing in
                // without one, would be the sign of a path that slipped past the challenge.
                twoFactorEnabled: Boolean(user.twoFactorEnabled),
              },
            });
          }),
        },
      ],
    },
  };
}

/**
 * What session, if any, this request arrived holding.
 *
 * `present` is whether a validly-signed session cookie was sent — the signature is checked with our
 * own secret, so a value that survives it was issued by us. `userId` is whose it is, which needs
 * the row and is therefore `null` once the handler has already deleted it (which is exactly what
 * finishing enrolment does).
 */
async function incomingSession(ctx: AuthMiddlewareContext): Promise<{ present: boolean; userId: string | null }> {
  try {
    const token = await ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret);
    if (!token) return { present: false, userId: null };
    const existing = await ctx.context.internalAdapter.findSession(token);
    return { present: true, userId: existing?.session?.userId ?? null };
  } catch {
    // Unreadable cookie: treat it as no session, which is the cautious answer — it means the
    // sign-in is challenged rather than waved through.
    return { present: false, userId: null };
  }
}

/**
 * Tear down the session that was just created and leave a pending challenge in its place.
 *
 * The order matters: the cookie goes first so a response that somehow escapes without the rest of
 * this running cannot carry a usable session, and `setNewSession(null)` follows the deletion so no
 * later hook reads a session row that is already gone.
 */
async function raiseTwoFactorChallenge(ctx: AuthMiddlewareContext, userId: string) {
  const created = ctx.context.newSession;
  deleteSessionCookie(ctx, true);
  if (created?.session?.token) {
    await ctx.context.internalAdapter.deleteSession(created.session.token);
  }
  ctx.context.setNewSession(null);

  const maxAge = TWO_FACTOR_CHALLENGE_MAX_AGE_SECONDS;
  const expiresAt = new Date(Date.now() + maxAge * 1000);
  // 20 url-safe characters, matching the shape the plugin's own identifiers take.
  const identifier = `2fa-${randomBytes(15).toString("base64url")}`;

  await ctx.context.internalAdapter.createVerificationValue({ value: userId, identifier, expiresAt });
  // The per-challenge attempt counter `verifyTwoFactor` consumes; without it the first code is
  // rejected as a challenge that was never armed.
  await ctx.context.internalAdapter.createVerificationValue({
    value: "0",
    identifier: `2fa-attempts-${identifier}`,
    expiresAt,
  });

  const cookie = ctx.context.createAuthCookie("two_factor", { maxAge });
  await ctx.setSignedCookie(cookie.name, identifier, ctx.context.secret, cookie.attributes);
}

/**
 * Where the user was heading before the challenge, when the endpoint carried one. `callbackURL`
 * arrives in a query string, so it goes through the shared same-origin check — an absolute URL, or
 * one with a tab in it, would turn the challenge page into an open redirect.
 */
function readCallbackUrl(ctx: { query?: Record<string, unknown> }): string | null {
  const raw = ctx.query?.callbackURL;
  if (typeof raw !== "string" || raw.length === 0) return null;
  let value: string;
  try {
    value = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return safeRelativePath(value);
}

/**
 * Endpoints that weaken an account's second factor, and which this app refuses to expose directly
 * to a browser.
 *
 * `/two-factor/disable` is the one that matters. Better Auth checks only the password there, and
 * this app sets `allowPasswordless: true` because most accounts here signed up through a magic link
 * and have no password at all — so for those accounts the stock endpoint would let anyone holding
 * the session cookie switch two-factor off with an empty body. That is precisely the thing two
 * factors exist to stop, and a code asked for in the dialog is not a control if the endpoint behind
 * it does not check one.
 *
 * `/two-factor/generate-backup-codes` is here for a smaller reason: it invalidates every existing
 * code, so it is worth an activity row and an email, and neither happens if the browser can reach
 * it on its own.
 *
 * Both are therefore reached only through `(iam)/lib/two-factor.rpc.ts`, which checks a current
 * code first and writes the record afterwards. The test is `ctx.request`: it is set for a request
 * that arrived over HTTP and unset for a server-side `auth.api` call, which is the only way our
 * own code reaches them (verified against better-auth 1.7.6).
 */
const SERVER_ONLY_TWO_FACTOR_PATHS = new Set(["/two-factor/disable", "/two-factor/generate-backup-codes"]);


/**
 * Credential changes that need a current code **when the account already has an authenticator app**.
 *
 * Only when it has one: an account with no second factor yet has nothing to prove, and its first
 * passkey is ordinary enrolment. An account whose only factor is a passkey is the gap this does not
 * close — proving it would mean a second WebAuthn ceremony before the first, which is a bigger
 * build; the doc says so rather than implying otherwise.
 */
const NEEDS_CURRENT_CODE_PATHS = new Set(["/passkey/verify-registration", "/passkey/delete-passkey"]);

export function guardTwoFactorChanges(): BetterAuthPlugin {
  return {
    id: "two-factor-changes-server-only",
    hooks: {
      before: [
        {
          matcher: (context) => Boolean(context.path && SERVER_ONLY_TWO_FACTOR_PATHS.has(context.path)),
          handler: createAuthMiddleware(async (ctx) => {
            if (!ctx.request) return;
            throw new APIError("FORBIDDEN", {
              message: "Use the console's own security settings to change two-factor.",
              code: "TWO_FACTOR_CHANGE_NOT_DIRECT",
            });
          }),
        },
        {
          matcher: (context) => Boolean(context.path && NEEDS_CURRENT_CODE_PATHS.has(context.path)),
          handler: createAuthMiddleware(async (ctx) => {
            // Our own server-side calls are already past whatever check made them; only a request
            // arriving from a browser has to prove itself here.
            if (!ctx.request) return;

            const session = await getSessionFromCtx(ctx);
            const userId = session?.user?.id;
            if (!userId) return; // Not signed in: the endpoint's own guard refuses it.

            const { requireCurrentCodeIfEnrolled } = await import("@/app/(iam)/lib/two-factor.credentials");
            await requireCurrentCodeIfEnrolled({
              userId,
              code: ctx.headers?.get(TWO_FACTOR_CODE_HEADER) ?? null,
              headers: ctx.headers ?? new Headers(),
            });
          }),
        },
      ],
    },
  };
}
