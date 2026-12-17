import "server-only";
import { db } from "@/lib/db"; // your drizzle instance
import { member, session, session as sessionTable, team, teamMember, user, user as userTable, verification } from "@/lib/db/schema/auth";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { nextCookies } from "better-auth/next-js";
import { admin, customSession, jwt, magicLink, organization, twoFactor } from "better-auth/plugins";
import { adminAc, userAc } from "better-auth/plugins/admin/access";
import { apiKey } from "@better-auth/api-key";
import { passkey } from "@better-auth/passkey";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { eq, and, like } from "drizzle-orm";
import { headers } from "next/headers";
import { writeFile } from "fs/promises";
import { join } from "path";
import { MagicLinkTemplate } from "./emails/magic-link";
import { VerifyEmailTemplate } from "./emails/verify-email";
import { getOnboardingState, isOnboardingComplete, setOnboardingState } from "./onboarding";
import { emailGoesToLog, sendEmail } from "./email";
import { AuthError } from "./errors";
import { emit } from "./events";
import { type MemberRole, toMemberRole } from "./permissions";
import { SYSTEM_ROLES } from "./system-role";
import { SESSION_COOKIE_PREFIX, consoleBaseUrl, cookiesAreSecure } from "./auth.cookies";
import { guardTwoFactorChanges, secondFactorOnEverySignIn, TWO_FACTOR_CHALLENGE_MAX_AGE_SECONDS } from "./auth.two-factor";
import { TwoFactorChangedTemplate, type TwoFactorChange } from "./emails/two-factor-changed";
import { consoleOrigins } from "./origin";
import { browserLink, consoleBrowserBase } from "./console-browser";
import { isE2eBuild } from "./e2e-build";
import { humanSignUpCheck } from "./auth.human-check";
import { invitationReadGuard } from "./auth.invitation-reads";
import { madeForInvitationEmailLink } from "./auth.made-for-invitation";
import { liveSessionOnly } from "./auth.live-session";
import { unconfirmedAccountProof } from "./auth.unconfirmed-account";
import { endedWaysIn, inFlightRecheck, inFlightTestHooks } from "./auth.in-flight";
import { RESET_PASSWORD_LINK_SECONDS, notifyPasswordChanged, passwordChangesServerOnly, recordPasswordChange, sendResetPasswordEmail } from "./auth.password";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  MCP_SCOPES,
  ORG_CLAIM,
  REFRESH_TOKEN_TTL_SECONDS,
  mcpResource,
} from "./mcp/config";
import { pickedThisSession } from "./mcp/org-pick";
import { mcpConnectEvents } from "./mcp/connect-event";
import { tolerantInit } from "./mcp/tolerant-init";
import { createDefaultUpdateSettings } from "@/app/(vm)/lib/auto-update-default";
import { socialProvidersConfig } from "./social-providers";
import { isProductionRuntime, isSelfHosted } from "./runtime-env";
import { currentSetup, gateUserCreate, pendingInvitationFor, selfHostedSignUpGate } from "./self-hosted/signup-gate.server";
import { admin as adminSeam, type SignupHookContext } from "@/lib/admin/server";
// The operator emails and the sign-up funnel, through the admin seam: nothing in the open build.
const { requestSignupNotice, recordAccountCreated, recordSignupStep, requestJourney } = adminSeam;
import { isOrgSuspended, signInBlockedBySuspension, suspendedAmong } from "./org-suspension.server";
import { banActive } from "./user-ban.server";
import { BANNED_SIGN_IN_CODE, bannedSignInMessage, SUSPENDED_SIGN_IN_CODE, suspendedSignInMessage } from "./sign-in-refusals";
import { supportAddress } from "./support-address";

export type AppUser = {
  id: string;
  name: string;
  email: string;
  createdAt: Date;
  updatedAt: Date;
};

export type AppSession = {
  userId: string;
  organizationId: string;
  teamId: string;
  user?: AppUser;
  memberRole: MemberRole;
  teamIds: string[];
};

/**
 * A sign-in URL in the log IS a sign-in credential: the magic-link URL signs the holder in, and so
 * does the verification URL (`autoSignInAfterVerification`). Logged unconditionally, anyone with
 * read access to the deployment's logs could become any user who had signed in recently.
 *
 * Dev and preview keep it — the AI testing flow and `scripts/dev-test-org.ts` read the link from
 * there, and those deployments have no real users. Production logs nothing (`isProductionRuntime`).
 */
function logSignInLink(label: string, url: string): void {
  // A self-hosted console with no email set up has no other way to hand the link over: its log is
  // the owner's own (docs/features/self-hosted.md).
  if (isProductionRuntime() && !(isSelfHosted() && emailGoesToLog())) return;
  console.log(label, url);
}

// Define auth options separately so we can pass them to customSession for type inference
const authOptions = {
  // better-auth's default (on in production), except in CI's e2e build: see lib/e2e-build.ts.
  rateLimit: {
    enabled: process.env.NODE_ENV === "production" && !isE2eBuild(),
    // MCP client registration needs no sign-in (docs/plans/controlplane-mcp.md §2.6). Per IP, and
    // per instance: the nightly prune of clients nobody connected is the backstop.
    customRules: {
      "/oauth2/register": { window: 3600, max: 10 },
      // Per instance, like the rest of this limiter: the sign-up check (`lib/auth.human-check.ts`) is
      // what stops scripts. This only slows one network down on top of better-auth's 3 per 10 s. It
      // counts the confirm step's refusals too, so it leaves room for a flagged person's retries.
      "/sign-up/email": { window: 3600, max: 10 },
      // Anyone may ask for a reset for any address; `sendResetPasswordEmail` also sends one a minute per account.
      "/request-password-reset": { window: 3600, max: 10 },
    },
  },
  baseURL: process.env.BETTER_AUTH_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : ""),
  database: drizzleAdapter(db, {
    provider: "pg",
  }),
  /**
   * Which origins may make a state-changing call to `/api/auth/*`. better-auth defaults to the
   * base URL alone; it is written out because boxes and the console share a site until T-69, which
   * makes "exactly these origins, nothing derived from a header" the property that matters. The
   * same list guards every other `/api/*` route, from `proxy.ts` (see `lib/origin.ts`).
   */
  trustedOrigins: (request?: Request) => consoleOrigins(request),
  advanced: {
    /**
     * The prefix is set here, not by better-auth: it would prepend `__Secure-`, and only `__Host-`
     * stops another host on `controlclaw.com` from writing a second copy of our session cookie.
     * See `lib/auth.cookies.ts` for why that matters and what happens on plain http.
     */
    useSecureCookies: false,
    cookiePrefix: SESSION_COOKIE_PREFIX,
    defaultCookieAttributes: {
      /**
       * `Lax`, not `None`. `None` sent the console's session to every site on the internet, which
       * made every state-changing console route forgeable from anywhere; nothing embeds the console
       * in a cross-site frame, so there was never anything to pay for it. `Lax` narrows that to the
       * boxes, which share our site, and the Origin check in `proxy.ts` closes those.
       */
      sameSite: "lax" as const,
      httpOnly: true,
      // `__Host-` requires both, and requires that no `Domain` is ever set.
      path: "/",
      secure: cookiesAreSecure(),
    },
  },
  session: {
    cookieCache: {
      enabled: true,
      maxAge: 5 * 60,
      strategy: "jwt" as const,
    },
  },
  // Google and GitHub, each on only when its env vars are set (lib/social-providers.ts).
  socialProviders: socialProvidersConfig(),
  account: {
    /**
     * Signing in with Google or GitHub for an email that already has an account adds that sign-in
     * to the account instead of refusing or making a second one. Linking needs both:
     *
     * - the provider says the email is verified. No provider is trusted by name
     *   (`trustedProviders` stays empty), so a profile without that flag never links; and
     *   `lib/social-providers.ts` refuses such a profile before it gets here anyway.
     * - the account here has a confirmed email (`requireLocalEmailVerified`, better-auth's default,
     *   written out). Without it, somebody could sign up with a password for another person's
     *   address and wait: the owner's later Google sign-in would join the account whose password
     *   the stranger still knows. Such an account is asked to sign in with an email link first,
     *   which confirms the address.
     *
     * The provider's name and picture never overwrite ours, and a different email never links.
     */
    accountLinking: {
      enabled: true,
      trustedProviders: [],
      requireLocalEmailVerified: true,
      allowDifferentEmails: false,
      updateUserInfoOnLink: false,
    },
  },
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: false,
    // Disable auto sign-in: with it on, better-auth creates the session inside the same sign-up
    // transaction, so `session.create.before` can't yet see the membership created by the
    // `user.create.after` hook (org creation) and throws "No organization found". The onboarding
    // wizard signs the user in explicitly in a follow-up request, by which point it's visible.
    autoSignIn: false,
    /**
     * "Forgot password?" (docs/features/sign-in.md). The answer is the same whether the address has
     * an account or not, and the email goes after the response. Every session ends with the reset. A
     * reset proves the address, so for an account whose address was never confirmed it also removes
     * every other way in first (`lib/auth.unconfirmed-account.ts`).
     */
    resetPasswordTokenExpiresIn: RESET_PASSWORD_LINK_SECONDS,
    revokeSessionsOnPasswordReset: true,
    sendResetPassword: async ({ user, url: built }: { user: { id: string; email: string }; url: string }, request?: Request) => {
      // A self-hosted console with Remote access: the link a person on another machine can open.
      const url = browserLink(built, consoleBaseUrl(), request);
      // A self-hosted console with no email set up: the link is in its log, like the sign-in links.
      logSignInLink("Password reset link", url);
      await sendResetPasswordEmail(user.id, user.email, url);
    },
    onPasswordReset: async ({ user }: { user: { id: string } }) => {
      // In one transaction holding the account's row: end every session and second-factor challenge,
      // then raise the count. better-auth's own delete of the sessions, after this returns, finds
      // nothing. A request that started before the commit sees the count change and takes itself back;
      // one that started after has no session left (lib/auth.in-flight.ts).
      await db
        .transaction(async (tx) => {
          await tx.select({ id: userTable.id }).from(userTable).where(eq(userTable.id, user.id)).for("update");
          await tx.delete(sessionTable).where(eq(sessionTable.userId, user.id));
          await tx.delete(verification).where(and(like(verification.identifier, "2fa-%"), eq(verification.value, user.id)));
          await endedWaysIn(tx, user.id);
        })
        .catch((error) => console.error("[password] could not end the sessions at the reset", error));
      // Neither of these throws.
      await recordPasswordChange(user.id, "reset");
      await notifyPasswordChanged(user.id, "reset");
    },
  },
  emailVerification: {
    // A self-hosted console creates only invited and setup accounts, with the email already
    // confirmed (`gateUserCreate`): nothing to verify.
    sendOnSignUp: !isSelfHosted(),
    autoSignInAfterVerification: true,
    sendVerificationEmail: async ({ user, url: built }: { user: { id: string; email: string }; url: string }, request?: Request) => {
      const url = browserLink(built, consoleBaseUrl(), request);
      logSignInLink("Verification email", url);
      try {
        await sendEmail(user.email, "Verify your email for ControlClaw", VerifyEmailTemplate({ link: url }));
        // The funnel. This can run before `user.create.after`: the sign-up check's journey for this
        // request keeps both on one journey.
        await recordSignupStep("verification_email_sent", { userId: user.id, journeyId: requestJourney(request, user.email, request?.headers), headers: request?.headers ?? null });
      } catch (verificationError) {
        console.error("Failed to send verification email", verificationError);
      }
    },
    afterEmailVerification: async (user: { id: string }, request?: Request) => {
      await recordSignupStep("email_verified", { userId: user.id, headers: request?.headers ?? null });
    },
  },
  databaseHooks: {
    user: {
      create: {
        // A self-hosted console creates only the setup's account and invited ones (lib/self-hosted).
        before: async (data: { email?: string | null; emailVerified?: boolean | null }, context?: { path?: string } | null) => gateUserCreate(data, context),
        // Since better-auth 1.5 this hook is deferred until the whole request handler has
        // finished. A magic-link or OAuth sign-in for a new email creates the session in that
        // same request, so the session hook below also creates the organization when it is
        // missing; `ensureOrganizationForUser` is idempotent so both paths can call it.
        after: async (user: any, context: SignupHookContext) => {
          await ensureOrganizationForUser(user);
          // Tells the ControlClaw team (docs/email.md). Never throws; Inngest sends the email later.
          await requestSignupNotice(user, context);
          // The funnel (docs/features/signup-funnel.md). Never throws.
          await recordAccountCreated(user, context);
        },
      },
    },
    session: {
      create: {
        before: async (sessionData: any) => {
          if (inFlightTestHooks.beforeSessionInsert) await inFlightTestHooks.beforeSessionInsert(sessionData.userId);
          // Every organization this person is in is suspended from the admin panel: nowhere to sign in to.
          if (await signInBlockedBySuspension(sessionData.userId)) {
            throw new APIError("FORBIDDEN", { message: suspendedSignInMessage(supportAddress()), code: SUSPENDED_SIGN_IN_CODE });
          }
          let context = await resolveStartingContext(sessionData.userId);

          if (!context) {
            const userRow = await db.query.user.findFirst({ where: eq(user.id, sessionData.userId) });
            if (userRow) {
              await ensureOrganizationForUser(userRow);
              context = await resolveStartingContext(sessionData.userId);
            }
          }

          if (!context) {
            console.error("No organization with a team found for user", sessionData.userId);
            throw new APIError("BAD_REQUEST", {
              message: "No organization found for user",
            });
          }

          return {
            data: {
              ...sessionData,
              activeOrganizationId: context.organizationId,
              activeTeamId: context.teamId,
            },
          };
        },
      },
    },
  },
  plugins: [
    magicLink({
      sendMagicLink: async ({ email, token, url: built }, request) => {
        const url = browserLink(built, consoleBaseUrl(), request);
        // Say it before sending a link that could not sign anyone in (a suspended organization).
        const existing = await db.query.user.findFirst({ where: eq(user.email, email.toLowerCase()), columns: { id: true, banned: true, banExpires: true } });
        // Nor one for a banned account (lib/user-ban.server.ts): the session hook would refuse it anyway.
        if (existing && banActive(existing)) throw new APIError("FORBIDDEN", { message: bannedSignInMessage(supportAddress()), code: BANNED_SIGN_IN_CODE });
        if (existing && (await signInBlockedBySuspension(existing.id))) {
          throw new APIError("FORBIDDEN", { message: suspendedSignInMessage(supportAddress()), code: SUSPENDED_SIGN_IN_CODE });
        }
        await sendEmail(email, "Your login link for ControlClaw", MagicLinkTemplate({ link: url }));
        logSignInLink("Magic link", url);

        // Same reasoning as logSignInLink: a file on the server holding a live sign-in URL is a
        // dev convenience, never a production one.
        if (process.env.DEBUG_WRITE_MAGIC_LINK && !isProductionRuntime()) {
          try {
            const filePath = join(process.cwd(), "magic-link.txt");
            await writeFile(filePath, url, "utf-8");
          } catch (error) {
            console.error("Failed to save magic link to file:", error);
          }
        }
      },
    }),
    organization({
      // A self-hosted console has one organization (docs/features/self-hosted.md). Our own calls
      // with a `userId` and no session (the setup's) are better-auth "system actions" and still pass.
      allowUserToCreateOrganization: () => !isSelfHosted(),
      membershipLimit: Number(process.env.ORG_MEMBERSHIP_LIMIT) || 50,
      teams: {
        enabled: true,
        defaultTeam: {
          enabled: true,
        },
      },
      organizationHooks: {
        // Every new organization, from sign-up and from the org switcher alike: automatic updates on
        // by default. Best effort: without the row the organization starts with them off, as before.
        afterCreateOrganization: async ({ organization: created }) => {
          await createDefaultUpdateSettings(created.id).catch((error) =>
            console.error("[auto-update] default not recorded", { organizationId: created.id, error }),
          );
        },
      },
    }),
    apiKey(),
    // `user.role` is the system role (see lib/system-role.ts): both owner and admin are operators.
    admin({
      adminRoles: [...SYSTEM_ROLES],
      roles: { owner: adminAc, admin: adminAc, user: userAc },
      // Its session hook refuses a banned account on every sign-in path (lib/user-ban.server.ts).
      bannedUserMessage: bannedSignInMessage(supportAddress()),
    }),
    /**
     * An authenticator app plus one-time backup codes. The OTP-over-email factor the plugin also
     * offers is deliberately left off: a code sent to the inbox that already holds the magic link
     * is not a second factor, it is the first one twice.
     *
     * `accountLockout` is the plugin's own defence against someone grinding six digits — ten
     * consecutive failures across every challenge and factor, then fifteen minutes of refusal.
     * It is spelled out rather than left to the default because it is the rate limit the task
     * asks for, and `authOptions.rateLimit` is off outside production.
     */
    // A sign-in, passkey, API key or two-factor written just after a removal or a reset takes itself
    // back (lib/auth.in-flight.ts). Before `twoFactor`: its after hook on `/sign-in/email` must see the
    // session the sign-in made, before the two-factor plugin swaps it for a challenge.
    inFlightRecheck(),
    twoFactor({
      issuer: "ControlClaw",
      twoFactorCookieMaxAge: TWO_FACTOR_CHALLENGE_MAX_AGE_SECONDS,
      accountLockout: { enabled: true, maxFailedAttempts: 10, durationSeconds: 900 },
      /**
       * Verify a code before the switch counts as on, so nobody locks themselves out of their own
       * account with a mistyped secret or a clock that is minutes off.
       */
      skipVerificationOnEnable: false,
      /**
       * Ask for the password only from people who have one. Most accounts here signed up through a
       * magic link and have no credential account at all; without this the plugin demands a
       * password they never set, and two-factor is unreachable for exactly the users the magic-link
       * gap above makes it most necessary for. Anyone who *does* have a password still has to
       * re-enter it before changing their second factor.
       */
      allowPasswordless: true,
    }),
    /**
     * Passkeys. A passkey is both factors at once — the authenticator will not release an
     * assertion until it has checked the person (PIN, fingerprint, face) — so signing in with one
     * is not challenged again (see `lib/auth.two-factor.ts`).
     *
     * `rpID` must be the bare hostname and `origin` the full origin, and a mismatch with the page
     * the browser is on makes registration fail with an opaque DOM error. Both are derived from
     * the one base URL the rest of auth already runs on rather than configured twice.
     */
    passkey({
      rpName: "ControlClaw",
      ...passkeyRelyingParty(),
    }),
    /**
     * The hosted MCP server's OAuth 2.1 authorization server (`docs/plans/controlplane-mcp.md` §2).
     * Sign-in is the console's own `/login`, reached through `/oauth/login`, so a second factor is
     * asked exactly as it is for the console. A person who belongs to more than one organization
     * picks one on `/oauth/organization`; the consent is tied to it, and the access token carries
     * it as `org_id`. The role is never on the token: the MCP route reads it on every call.
     */
    jwt(),
    tolerantInit(mcp({
      resource: mcpResource(),
      loginPage: "/oauth/login",
      consentPage: "/oauth/consent",
      scopes: MCP_SCOPES,
      // A connection is always a person; no machine-to-machine tokens.
      grantTypes: ["authorization_code", "refresh_token"],
      accessTokenExpiresIn: ACCESS_TOKEN_TTL_SECONDS,
      refreshTokenExpiresIn: REFRESH_TOKEN_TTL_SECONDS,
      // CIMD first (Claude publishes one); DCR for the clients that still need it (D3).
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      postLogin: {
        page: "/oauth/organization",
        // The picker shows when the person has a choice to make, or when the session's active
        // organization is one they no longer belong to: the consent must never be tied to it.
        shouldRedirect: async ({ session, headers }) => {
          if (pickedThisSession(headers, session.id)) return false;
          const organizationId = (session as { activeOrganizationId?: string | null }).activeOrganizationId;
          if (!organizationId || !(await findMembership(session.userId, organizationId))) return true;
          return (await countMemberships(session.userId)) > 1;
        },
        consentReferenceId: async ({ session }) => {
          const organizationId = (session as { activeOrganizationId?: string | null }).activeOrganizationId;
          if (!organizationId || !(await findMembership(session.userId, organizationId)))
            throw new APIError("FORBIDDEN", { message: "Choose an organization you belong to" });
          return organizationId;
        },
      },
      customAccessTokenClaims: ({ referenceId }) => (referenceId ? { [ORG_CLAIM]: referenceId } : {}),
    })),
    cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
    mcpConnectEvents(),
    // Must sit after `twoFactor`: it covers the sign-in paths that plugin's own hook does not.
    secondFactorOnEverySignIn(),
    // Keeps `/two-factor/disable` and `/two-factor/generate-backup-codes` off the public API, so
    // both go through `(iam)/lib/two-factor.rpc.ts` and are checked and recorded.
    guardTwoFactorChanges(),
    // Sign-ups need a browser and a person: BotID, then Turnstile or an emailed link. Off on a
    // self-hosted console, where sign-up is closed instead.
    selfHostedSignUpGate(),
    // Plain members do not see who was invited, and better-auth's own accept, reject and
    // get-invitation are refused: `members.accept` with the link's key is the one way in
    // (lib/auth.invitation-reads.ts).
    invitationReadGuard(),
    // An email link to an account made for an invitation: no second-factor challenge, and the
    // session is marked for the acceptance (lib/auth.made-for-invitation.ts).
    madeForInvitationEmailLink(),
    // An email link, the confirmation link or a password reset to an account whose address was
    // never confirmed removes every way in a stranger could have added (lib/auth.unconfirmed-account.ts).
    unconfirmedAccountProof(),
    // `/change-password` only through Settings, Security (lib/auth.password.ts).
    passwordChangesServerOnly(),
    // A removed session cannot add a sign-in on its cookie's cached copy (lib/auth.live-session.ts).
    liveSessionOnly(),
    humanSignUpCheck(),
  ],
};

/**
 * The WebAuthn relying party.
 *
 * `BETTER_AUTH_URL` only, deliberately — not `consoleBaseUrl()`, which falls back to `VERCEL_URL`.
 * That is the per-deployment hostname, and a passkey is bound to the host it was registered on: one
 * created against `controlclaw-abc123.vercel.app` is useless the moment that preview is replaced,
 * and it would not match the domain anybody actually visits. Better to leave it unset there and let
 * passkey registration fail plainly on previews than to mint credentials that quietly stop working.
 *
 * Unset also in a plain local checkout, where the plugin's own `localhost` default is right.
 */
function passkeyRelyingParty(): { rpID?: string; origin?: string } {
  const base = process.env.BETTER_AUTH_URL;
  if (!base) return {};
  try {
    const url = new URL(base);
    return { rpID: url.hostname, origin: url.origin };
  } catch {
    return {};
  }
}

/**
 * Tell the account holder that their second factor changed. Sent for all three of turning it on,
 * turning it off and an operator reset, because the one that matters is the one the account holder
 * did not do — that email is how someone finds out their account was taken over.
 *
 * Never allowed to fail the change it describes: a bounced notification must not leave two-factor
 * half-off.
 */
export async function notifyTwoFactorChanged(
  userId: string,
  change: TwoFactorChange,
  options?: { byOperator?: boolean },
): Promise<void> {
  try {
    const row = await db.query.user.findFirst({ where: eq(user.id, userId), columns: { email: true, name: true } });
    if (!row) return;
    const subject =
      change === "enabled"
        ? "Two-factor sign-in is on for your ControlClaw account"
        : change === "disabled"
          ? "Two-factor sign-in was turned off on your ControlClaw account"
          : change === "backup_codes_regenerated"
            ? "Your ControlClaw backup codes were replaced"
            : "Your ControlClaw two-factor sign-in was reset";
    await sendEmail(
      row.email,
      subject,
      TwoFactorChangedTemplate({
        name: row.name ?? "",
        change,
        byOperator: options?.byOperator ?? false,
        /**
         * Absolute, always. `consoleBaseUrl()` is empty in a plain checkout with no
         * `BETTER_AUTH_URL`, and a relative href in an email is a dead link wherever it is opened.
         */
        link: `${consoleBrowserBase(consoleBaseUrl() || "https://controlclaw.com")}/settings/security`,
      }),
    );
  } catch (error) {
    console.error("Failed to send two-factor notification", { change, error });
  }
}

/**
 * The teams of one organization the user belongs to. `team_member` has no organization column, so
 * the org scope comes from the join — without it a user in two organizations would carry the other
 * organization's team ids into the session.
 */
async function loadTeamIds(userId: string, organizationId: string): Promise<string[]> {
  const rows = await db
    .select({ teamId: teamMember.teamId })
    .from(teamMember)
    .innerJoin(team, eq(teamMember.teamId, team.id))
    .where(and(eq(teamMember.userId, userId), eq(team.organizationId, organizationId)));
  return rows.map((r) => r.teamId);
}

/** The caller's membership in one organization, or undefined when they do not belong to it. */
async function countMemberships(userId: string): Promise<number> {
  const rows = await db.select({ id: member.id }).from(member).where(eq(member.userId, userId)).limit(2);
  return rows.length;
}

/** The member's role, or null when they are not a member or their account is banned. */
async function findMembership(userId: string, organizationId: string) {
  const [row] = await db
    .select({ role: member.role, banned: user.banned, banExpires: user.banExpires })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.userId, userId), eq(member.organizationId, organizationId)))
    .limit(1);
  // A banned account's session still in the cookie cache gets no role, and `readSession` then reads the
  // session again from the database, where the ban deleted it.
  return row && !banActive(row) ? { role: row.role } : null;
}

/**
 * Pick the organization a fresh session starts in. Only organizations where this user also has a
 * team qualify, so `activeOrganizationId` and `activeTeamId` always describe the same one.
 *
 * An organization with an unfinished onboarding draft is the last resort: a user invited to a real
 * organization also gets a personal one at signup (see `ensureOrganizationForUser`), and that
 * personal org still carries a `pending` draft. Starting there would bounce them into the signup
 * wizard, which has no way back to the console — and the org switcher lives inside the console.
 *
 * A user can belong to several organizations; they switch with `organizations.setActive`.
 */
async function resolveStartingContext(userId: string): Promise<{ organizationId: string; teamId: string } | null> {
  const memberships = await db.query.member.findMany({
    where: eq(member.userId, userId),
    columns: { organizationId: true },
    orderBy: (m, { asc }) => [asc(m.createdAt)],
  });

  let draft: { organizationId: string; teamId: string } | null = null;
  // A suspended organization is never where a session starts (lib/org-suspension.server.ts).
  const suspended = await suspendedAmong(memberships.map((m) => m.organizationId));

  for (const m of memberships) {
    if (suspended.has(m.organizationId)) continue;
    const teamIds = await loadTeamIds(userId, m.organizationId);
    if (teamIds.length === 0) continue;

    const candidate = { organizationId: m.organizationId, teamId: teamIds[0] };
    const onboarding = await getOnboardingState(m.organizationId);
    // A null state is a legacy/seeded org, which the console also treats as done.
    if (!onboarding || isOnboardingComplete(onboarding)) return candidate;
    draft ??= candidate;
  }

  return draft;
}

/**
 * Give a new user their own organization (with the default team) unless they already belong to
 * one. Safe to call more than once for the same user: the deferred `user.create.after` hook and
 * the session hook may both reach it in one request.
 *
 * Invited users get one too. A session needs an organization and a team (`session.activeTeamId`
 * is NOT NULL) and an invitation is only accepted *after* signing in, so skipping this for a
 * pending invitee would leave them unable to sign in at all. They end up in two organizations,
 * which is what the org switcher is for.
 */
export async function ensureOrganizationForUser(u: { id: string; email: string; name?: string | null }) {
  if (isSelfHosted()) return ensureSelfHostedMembership(u);
  try {
    const existing = await db.query.member.findFirst({ where: eq(member.userId, u.id), columns: { id: true } });
    if (existing) return;

    console.log("Creating organization for user", u.id, u.email);
    const org: any = await auth.api.createOrganization({
      body: { name: u.email, slug: u.email, userId: u.id },
    });
    if (!org) {
      console.error("Failed to create organization for", u.id);
      throw new APIError("BAD_REQUEST", { message: "Failed to create organization" });
    }

    // No subscription is created at signup. The user goes through onboarding (configure agent →
    // choose plan → pay, or straight to provisioning with ONBOARDING_SKIP_PAYMENT); mark the org's
    // onboarding as pending so the dashboard guard routes the owner into the flow. No welcome email
    // here: it goes once the agent onboarding creates is running, and `welcomePending` is what lets
    // it (`app/(vm)/lib/agent-ready-welcome.server.ts`).
    await setOnboardingState(org.id, { status: "pending", welcomePending: true });
  } catch (e) {
    console.error(e);
    throw e;
  }
}

/** One at a time in this process: the setup's own call and better-auth's deferred hook can overlap. */
let membershipQueue: Promise<unknown> = Promise.resolve();

/**
 * A self-hosted console has one organization (docs/features/self-hosted.md). A new account joins
 * it through the invitation that let it be created, and the setup's account creates it. Nobody
 * gets an organization of their own. Without either (which the sign-up gate prevents) nothing is
 * made, and the session hook then refuses the sign-in.
 */
function ensureSelfHostedMembership(u: { id: string; email: string }): Promise<void> {
  const run = membershipQueue.then(async () => {
    const existing = await db.query.member.findFirst({ where: eq(member.userId, u.id), columns: { id: true } });
    if (existing) return;

    const invite = await pendingInvitationFor(u.email);
    if (invite) {
      // Imported here: invite-acceptance reads the billing seam, which must not load with lib/auth.
      const { acceptInvitation } = await import("@/app/(auth)/lib/invite-acceptance");
      // The account was made for this invitation: by a password sign-up with the link's key, an
      // email link, or a provider that confirmed the address (signup-gate.server.ts).
      await acceptInvitation(invite.id, u, { madeForThisInvitation: true });
      return;
    }

    const setup = currentSetup(u.email);
    if (!setup) return;
    if (await db.query.organization.findFirst({ columns: { id: true } })) return;
    const slug = setup.organizationName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "organization";
    const org = (await auth.api.createOrganization({ body: { name: setup.organizationName, slug, userId: u.id } })) as { id: string } | null;
    if (!org) throw new APIError("BAD_REQUEST", { message: "Failed to create organization" });
    // No onboarding wizard: the setup page was the whole of it.
    await setOnboardingState(org.id, { status: "completed", completedAt: new Date().toISOString() });
  });
  membershipQueue = run.catch(() => undefined);
  return run;
}

export const auth = betterAuth({
  ...authOptions,
  plugins: [
    ...(authOptions.plugins ?? []),
    customSession(async ({ user, session }) => {
      // Everything here is scoped to the ACTIVE organization: a user can belong to several, and
      // the role and the teams differ between them. The role NEVER comes from a different
      // organization than the one the session points at — that pairing is what keeps a read
      // scoped to one organization from being authorized by a role held in another.
      const sessionRow = session as { id?: string; activeOrganizationId?: string | null; activeTeamId?: string | null };
      // The cookie's cached copy can outlive the session's row by five minutes. A removed session
      // (`acceptInvitation` removing a stranger's sign-ins, a sign-out elsewhere) is no session.
      if (sessionRow.id && !(await db.query.session.findFirst({ where: eq(sessionTable.id, sessionRow.id), columns: { id: true } }))) {
        return null as never;
      }
      let organizationId: string | null = sessionRow.activeOrganizationId ?? null;
      let activeTeamId: string | null = sessionRow.activeTeamId ?? null;

      // A suspended organization counts as one the user is not in: the session moves to another.
      let membership = organizationId && !(await isOrgSuspended(organizationId)) ? await findMembership(session.userId, organizationId) : null;

      if (!membership || !organizationId) {
        // The active organization is gone — deleted, or the user was removed from it. Move the
        // session to one they are still a member of instead of stranding them on an error page;
        // the session row itself is rewritten the next time they switch organization.
        const fallback = await resolveStartingContext(session.userId);
        if (!fallback) {
          return { user, session, memberRole: null, teamIds: [] as string[] };
        }
        organizationId = fallback.organizationId;
        activeTeamId = fallback.teamId;
        membership = await findMembership(session.userId, organizationId);
        if (!membership) {
          return { user, session, memberRole: null, teamIds: [] as string[] };
        }
      }

      const teamIds = await loadTeamIds(session.userId, organizationId);

      return {
        user,
        session: { ...session, activeOrganizationId: organizationId, activeTeamId },
        memberRole: toMemberRole(membership.role),
        teamIds,
      };
    }, authOptions),
    nextCookies(),
  ],
});

/**
 * Read the session, and read it again from the database when it reports no role.
 *
 * The session cookie cache (5 minutes, see `authOptions.session`) can hold a payload written
 * before the membership changed — a removal, or a role change made in another tab. A missing role
 * is the one case worth paying a database round-trip for: it is also what lets `customSession`
 * move a session off an organization the user no longer belongs to.
 */
async function readSession() {
  const requestHeaders = await headers();
  const response = await auth.api.getSession({ headers: requestHeaders });

  if (response && !(response as { memberRole?: unknown }).memberRole) {
    return await auth.api.getSession({ headers: requestHeaders, query: { disableCookieCache: true } });
  }
  return response;
}

export async function getSession(): Promise<AppSession> {
  const response = await readSession();

  if (!response) {
    throw new AuthError("Unauthorized", 401);
  }

  const sessionData = response.session as any;
  const userId = sessionData.userId;
  const organizationId = sessionData.activeOrganizationId;
  const teamId = sessionData.activeTeamId;

  if (!userId || !organizationId || !teamId) {
    throw new AuthError("Invalid session", 403);
  }

  const memberRole = response.memberRole as MemberRole | null | undefined;
  if (!memberRole) {
    throw new AuthError("Not a member of the active organization", 403);
  }
  const teamIds: string[] = response.teamIds ?? [teamId];

  return {
    userId,
    organizationId,
    teamId,
    user: response.user,
    memberRole,
    teamIds,
  };
}

export async function getSessionIfExists(): Promise<AppSession | null> {
  const response = await readSession();

  if (!response) {
    return null;
  }

  const sessionData = response.session as any;
  const userId = sessionData.userId;
  const organizationId = sessionData.activeOrganizationId;
  const teamId = sessionData.activeTeamId;

  if (!userId || !organizationId || !teamId) {
    return null;
  }

  // "If exists" means exactly that: a user who belongs to no organization at all (removed from
  // their last one) has no usable session rather than an error. This is called from the root
  // layout, so throwing here would break every page, signed in or not.
  const memberRole = response.memberRole as MemberRole | null | undefined;
  if (!memberRole) {
    return null;
  }
  const teamIds: string[] = response.teamIds ?? [teamId];

  return {
    userId,
    organizationId,
    teamId,
    user: response.user,
    memberRole,
    teamIds,
  };
}
