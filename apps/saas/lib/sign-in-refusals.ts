/**
 * Why a sign-in was refused by the admin panel, as the sign-in page says it. No `server-only`: the
 * page maps a Google or GitHub `?error=` code to these too (`lib/social-providers.shared.ts`).
 */

/** An organization suspended or banned from the admin panel (lib/org-suspension.server.ts). */
export const SUSPENDED_SIGN_IN_CODE = "ORG_SUSPENDED";
export function suspendedSignInMessage(support: string | null | undefined): string {
  return `Your organization is suspended, so you can't sign in.${writeToSupport(support, " if you think this is a mistake")}`;
}

/** A banned account (lib/user-ban.server.ts). The code is better-auth's own. */
export const BANNED_SIGN_IN_CODE = "BANNED_USER";
export function bannedSignInMessage(support: string | null | undefined): string {
  return `This account is banned, so you can't sign in.${writeToSupport(support, " if you think this is a mistake")}`;
}

/**
 * " Write to <address><rest>.", or nothing when there is no support address (`SUPPORT_EMAIL` unset,
 * `lib/support-address.ts`). Starts with a space, to follow a sentence.
 */
export function writeToSupport(support: string | null | undefined, rest = ""): string {
  return support ? ` Write to ${support}${rest}.` : "";
}
