import "server-only";
import { github, google } from "better-auth/social-providers";
import type { SocialProviderId } from "./social-providers.shared";

/**
 * Google and GitHub sign-in. How to create the two OAuth apps, their redirect URIs and the env vars:
 * `docs/ops/social-login.md`.
 *
 * A provider is on only when both its client id and its secret are set. With neither set there are
 * no buttons and `/sign-in/social` answers "provider not found", so a deployment without the
 * credentials keeps working exactly as before.
 */

type Env = Record<string, string | undefined>;

function credentials(env: Env, prefix: "GOOGLE" | "GITHUB"): { clientId: string; clientSecret: string } | null {
  const clientId = env[`${prefix}_CLIENT_ID`]?.trim();
  const clientSecret = env[`${prefix}_CLIENT_SECRET`]?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

/**
 * Accept a Google or GitHub profile only when the provider says its email is verified.
 *
 * better-auth already refuses to *link* an unverified provider email to an existing account. It
 * still *creates* a new account from one, and that account then owns the address: whoever later
 * signs in with an email link to that address lands in an account a stranger's GitHub is attached
 * to. Refusing the profile here closes both cases with one rule. better-auth turns the `null` into
 * `?error=unable_to_get_user_info`, which the sign-in page explains.
 *
 * Google reports `email_verified` in its ID token. GitHub's `/user` has no such field; better-auth
 * reads `/user/emails` and takes the `verified` flag of the address it picked.
 */
export function verifiedEmailOnly<Token, Info extends { user?: { email?: string | null; emailVerified?: boolean } } | null>(
  getUserInfo: (token: Token) => Promise<Info>,
): (token: Token) => Promise<Info | null> {
  return async (token) => {
    const info = await getUserInfo(token);
    if (!info?.user?.email || info.user.emailVerified !== true) return null;
    return info;
  };
}

/** The `socialProviders` block for better-auth, built from the environment. */
export function socialProvidersConfig(env: Env = process.env) {
  const config: {
    google?: Parameters<typeof google>[0];
    github?: Parameters<typeof github>[0];
  } = {};

  const googleCreds = credentials(env, "GOOGLE");
  if (googleCreds) {
    config.google = {
      ...googleCreds,
      // Always show Google's account chooser, so somebody signed in to two Google accounts picks one.
      prompt: "select_account",
      getUserInfo: verifiedEmailOnly(google(googleCreds).getUserInfo),
    };
  }

  const githubCreds = credentials(env, "GITHUB");
  if (githubCreds) {
    config.github = {
      ...githubCreds,
      getUserInfo: verifiedEmailOnly(github(githubCreds).getUserInfo),
    };
  }

  return config;
}

/** Which buttons the sign-in pages show. */
export function enabledSocialProviders(env: Env = process.env): SocialProviderId[] {
  const out: SocialProviderId[] = [];
  if (credentials(env, "GOOGLE")) out.push("google");
  if (credentials(env, "GITHUB")) out.push("github");
  return out;
}
