import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { and, desc, eq, gt } from "drizzle-orm";
import { db } from "@/lib/db";
import { invitation, user } from "@/lib/db/schema/auth";
import { isSelfHosted } from "@/lib/runtime-env";
import { INVITATION_HEADER, SIGNUP_CLOSED_CODE, SIGNUP_CLOSED_MESSAGE } from "./words";
import { invitationKeyMatches as keyMatches } from "../invitation-key.server";

/**
 * Who may create an account on a self-hosted console (docs/features/self-hosted.md):
 *
 * - the first user, through the setup page (`completeSetup`, which runs the create inside
 *   `asSetup`); and
 * - after that, only an address with a pending invitation.
 *
 * Every other create is refused, whichever way it comes: a password sign-up, an email link for a
 * new address, or Google and GitHub. The cloud is never asked: these only act with `SELF_HOSTED`.
 */

/** The setup page's own create, so the gate lets it through. */
const setupContext = new AsyncLocalStorage<{ email: string; organizationName: string }>();

export function asSetup<T>(setup: { email: string; organizationName: string }, run: () => Promise<T>): Promise<T> {
  return setupContext.run({ ...setup, email: setup.email.toLowerCase() }, run);
}

/** The setup that is creating `email` right now, if any. */
export function currentSetup(email: string): { organizationName: string } | null {
  const setup = setupContext.getStore();
  return setup && setup.email === email.toLowerCase() ? { organizationName: setup.organizationName } : null;
}

/** The newest invitation still waiting for `email`, across the console (there is one organization). */
export async function pendingInvitationFor(email: string): Promise<{ id: string; organizationId: string } | null> {
  const row = await db.query.invitation.findFirst({
    where: and(eq(invitation.email, email.toLowerCase()), eq(invitation.status, "pending"), gt(invitation.expiresAt, new Date())),
    columns: { id: true, organizationId: true },
    orderBy: [desc(invitation.createdAt)],
  });
  return row ?? null;
}

/** Whether a new account for `email` may be created here. */
export async function mayCreateAccount(email: string): Promise<boolean> {
  if (currentSetup(email)) return true;
  return (await pendingInvitationFor(email)) !== null;
}

/**
 * A password sign-up carries `<invitation id>:<key>` (`INVITATION_HEADER`), from the link's `#key=`,
 * and it must name a pending invitation for that address. Neither the address nor the id is enough:
 * any member can read both (`invitation-key.server.ts`). The key is only in the link.
 */
async function invitationKeyMatches(email: string, header: string | null | undefined): Promise<boolean> {
  const [invitationId, key] = (header ?? "").split(":", 2);
  if (!invitationId || !key || !keyMatches(invitationId, email, key)) return false;
  const row = await db.query.invitation.findFirst({
    where: and(eq(invitation.id, invitationId), eq(invitation.email, email), eq(invitation.status, "pending"), gt(invitation.expiresAt, new Date())),
    columns: { id: true },
  });
  return !!row;
}

function closed(status: "FORBIDDEN" | "BAD_REQUEST" = "FORBIDDEN"): APIError {
  return new APIError(status, { message: SIGNUP_CLOSED_MESSAGE, code: SIGNUP_CLOSED_CODE });
}

/**
 * `databaseHooks.user.create.before`: the backstop every way of creating a user passes through
 * (better-auth's own routes, the email link, Google and GitHub, the admin plugin all go through
 * `internalAdapter.createUser`).
 *
 * - `/sign-up/email` was let through by `selfHostedSignUpGate` only for the setup or with the
 *   invitation's key, so its address is confirmed: the key reached that address (or the owner
 *   handed the link over from the log), and the setup's owner typed theirs next to a token only
 *   the log shows. No verification email is sent for it.
 * - Any other create (an email link, which better-auth marks confirmed itself, or Google or GitHub)
 *   needs a pending invitation for the address and an address the provider says is confirmed.
 *   Nothing here marks it confirmed. `lib/social-providers.ts` already refuses an unconfirmed
 *   provider address; this is the second check.
 *
 * Refuses with BAD_REQUEST, not FORBIDDEN: `/sign-up/email` turns a FORBIDDEN from here into a
 * generic "check your email" success (its answer for an address that exists), which would hide the
 * refusal.
 */
export async function gateUserCreate(
  data: { email?: string | null; emailVerified?: boolean | null },
  context?: { path?: string } | null,
): Promise<{ data: { emailVerified: true } } | undefined> {
  if (!isSelfHosted()) return undefined;
  const email = (data.email ?? "").trim().toLowerCase();
  if (!email || !(await mayCreateAccount(email))) throw closed("BAD_REQUEST");
  if (currentSetup(email) || context?.path === "/sign-up/email") return { data: { emailVerified: true } };
  if (data.emailVerified !== true) throw closed("BAD_REQUEST");
  return undefined;
}

/**
 * Before better-auth does anything, on a self-hosted console only:
 *
 * - `/sign-up/email` is refused, with the reason, unless it is the setup's own call or it carries
 *   the invitation's key (the invitation page sends it).
 * - `/sign-in/magic-link` for an address with no account and no pending invitation answers exactly
 *   as a sent link does, and sends nothing, so the endpoint does not tell who has an account. For an
 *   invited address the link goes to that address, or to the log when there is no email, so whoever
 *   opens it holds the address or the log.
 */
export function selfHostedSignUpGate(): BetterAuthPlugin {
  return {
    id: "self-hosted-sign-up-gate",
    hooks: {
      before: [
        {
          matcher: (context) => isSelfHosted() && (context.path === "/sign-up/email" || context.path === "/sign-in/magic-link"),
          handler: createAuthMiddleware(async (ctx) => {
            const email = typeof ctx.body?.email === "string" ? ctx.body.email.trim().toLowerCase() : "";
            if (!email) return; // The endpoint's own validation refuses it.
            if (ctx.path === "/sign-in/magic-link") {
              const existing = await db.query.user.findFirst({ where: eq(user.email, email), columns: { id: true } });
              if (existing || (await mayCreateAccount(email))) return;
              // The magic-link endpoint's own answer for a link it sent.
              return ctx.json({ status: true });
            }
            // `/sign-up/email`: our own setup call, or the invitation page with the invitation's key.
            if (currentSetup(email)) return;
            if (!(await invitationKeyMatches(email, ctx.headers?.get(INVITATION_HEADER)))) throw closed();
          }),
        },
      ],
    },
  };
}
