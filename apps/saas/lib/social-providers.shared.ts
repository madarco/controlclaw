/**
 * The Google and GitHub sign-in buttons: which providers there are, and what to say when one fails.
 * No `server-only`: the sign-in pages read it too. Which providers are switched on is decided on the
 * server, in `lib/social-providers.ts`.
 */

import { BANNED_SIGN_IN_CODE, bannedSignInMessage, SUSPENDED_SIGN_IN_CODE, suspendedSignInMessage } from "./sign-in-refusals";

export const SOCIAL_PROVIDER_IDS = ["google", "github"] as const;
export type SocialProviderId = (typeof SOCIAL_PROVIDER_IDS)[number];

export const SOCIAL_PROVIDER_LABELS: Record<SocialProviderId, string> = {
  google: "Google",
  github: "GitHub",
};

export function isSocialProviderId(value: unknown): value is SocialProviderId {
  return typeof value === "string" && (SOCIAL_PROVIDER_IDS as readonly string[]).includes(value);
}

/**
 * The message for an `?error=` that better-auth adds to the sign-in page after a failed Google or
 * GitHub sign-in. `provider` is the one the person picked (the sign-in page puts it in the error
 * URL), so the message can name it. `support` is the address to write to (`lib/support-address.ts`), or null. Unknown codes get a generic line rather than the raw code.
 */
export function socialSignInErrorMessage(code: string | null, provider: string | null, support: string | null = null): string | null {
  if (!code) return null;
  const name = isSocialProviderId(provider) ? SOCIAL_PROVIDER_LABELS[provider] : "Google or GitHub";
  switch (code) {
    case BANNED_SIGN_IN_CODE:
      return bannedSignInMessage(support);
    case SUSPENDED_SIGN_IN_CODE:
      return suspendedSignInMessage(support);
    case "access_denied":
      return `You cancelled the ${name} sign-in. Try again, or sign in with your email.`;
    case "account_not_linked":
      return `There is already a ControlClaw account with this email, and the email is not confirmed yet. Sign in with an email link once, then ${name} works too.`;
    case "unable_to_get_user_info":
    case "email_not_found":
    case "email_not_verified":
      return `${name} didn’t give us a verified email address. Verify your email with ${name}, or sign in with your email here.`;
    case "account_already_linked_to_different_user":
      return `This ${name} account is already used by another ControlClaw account.`;
    default:
      return `Couldn’t sign you in with ${name}. Try again, or sign in with your email.`;
  }
}
