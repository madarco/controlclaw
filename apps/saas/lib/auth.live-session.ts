import "server-only";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";

/**
 * A session that was removed is dead at once, also where better-auth trusts the cookie's copy.
 *
 * The session cookie carries a signed copy of the session for five minutes (`session.cookieCache`
 * in `lib/auth.ts`), and better-auth's own endpoints accept it without reading the database. So a
 * session removed a moment ago (when an invitation removes a stranger's sign-ins, see
 * `acceptInvitation`) could still add a passkey, turn on two-factor, make an API key, or invite
 * itself to an organization it can see. So on every better-auth endpoint, a session cookie must
 * name a session that still exists, except on the ones a browser uses to sign in again
 * (`SIGN_IN_AGAIN`), where an old cookie is normal.
 *
 * The console's own calls go through `customSession` in `lib/auth.ts`, which checks the same.
 */

/** Paths (or prefixes ending in `/`) where an old session cookie is normal and harmless. */
export const SIGN_IN_AGAIN = [
  "/sign-in/",
  "/sign-up/",
  "/sign-out",
  "/get-session",
  "/magic-link/",
  "/verify-email",
  "/send-verification-email",
  "/callback/",
  "/oauth2/callback/",
  // "Forgot password?", the emailed link (`/reset-password/<token>`) and saving the new password:
  // a browser whose session just ended (a reset or a password change elsewhere) is the usual one here.
  "/request-password-reset",
  "/reset-password",
  "/reset-password/",
  "/passkey/generate-authenticate-options",
  "/passkey/verify-authentication",
  // Not `/two-factor/verify-*`: with a session they finish turning two-factor on. A sign-in's
  // challenge carries no session cookie (raising it deletes the cookie, lib/auth.two-factor.ts).
  "/error",
  "/ok",
] as const;

function signsInAgain(path: string): boolean {
  return SIGN_IN_AGAIN.some((p) => (p.endsWith("/") ? path.startsWith(p) : path === p));
}

export const SESSION_ENDED_MESSAGE = "Your session ended. Sign in again.";

/** Marks the one redirect `/oauth2/authorize` makes after dropping a dead cookie. */
const RETRIED = "cc_session_cleared";

export function liveSessionOnly(): BetterAuthPlugin {
  return {
    id: "live-session-only",
    hooks: {
      before: [
        {
          matcher: (context) => !!context.path && !signsInAgain(context.path),
          handler: createAuthMiddleware(async (ctx) => {
            let token: string | null | false = null;
            try {
              token = await ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret);
            } catch {
              return; // An unreadable cookie is no session; the endpoint decides.
            }
            if (!token) return;
            const row = await ctx.context.internalAdapter.findSession(token);
            if (row) return;
            // A browser being sent through MCP sign-in: drop the dead cookie and send it back to the
            // same address on our own base URL, where the endpoint, finding no session, sends it to
            // sign in as usual. Once only: a cookie that could not be dropped gets the 401 below.
            if (ctx.path === "/oauth2/authorize" && ctx.request?.method === "GET") {
              const again = new URL(ctx.request.url);
              if (!again.searchParams.has(RETRIED)) {
                deleteSessionCookie(ctx);
                const target = new URL(`${ctx.context.baseURL.replace(/\/$/, "")}/oauth2/authorize`);
                again.searchParams.forEach((value, key) => target.searchParams.append(key, value));
                target.searchParams.set(RETRIED, "1");
                throw ctx.redirect(target.toString());
              }
            }
            throw new APIError("UNAUTHORIZED", { message: SESSION_ENDED_MESSAGE });
          }),
        },
      ],
    },
  };
}
