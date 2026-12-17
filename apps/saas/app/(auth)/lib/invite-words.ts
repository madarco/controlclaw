/**
 * The link's key is missing or wrong (`acceptInvitation`). Worded for both an email with a code
 * under its button and one sent before links carried a key.
 */
export const OPEN_THE_LINK_AS_IT_CAME_MESSAGE =
  "To accept, this page needs the code from your invitation email. Open the email's button again, or paste the code printed under it. If your email has no code, have the link sent again.";

/** The `reason` in the accept error's data when the key is missing or wrong. */
export const NEEDS_KEY_REASON = "needs_key";

/** Said when this browser's session ended before accepting (it was signed out elsewhere). */
export const SIGNED_OUT_BEFORE_ACCEPT_MESSAGE = "You were signed out in this browser. Sign in again to accept.";

/** The `reason` in the accept error's data when the session is gone. */
export const SIGNED_OUT_REASON = "signed_out";

/**
 * Shown once after accepting, when the account had been made with a password before its address
 * was confirmed and its other sign-ins were removed (`acceptInvitation`).
 */
export const SIGN_INS_REMOVED_MESSAGE =
  "You're in. An account with your address had been made after you were invited, maybe by someone else, so every other way to sign in to it was removed: its password, passkeys, two-factor, API keys and connected apps. From now on, sign in with an email link.";

/** Added when the untouched organization from that account's sign-up was deleted too. */
export const organizationsDeletedMessage = (names: string[]) =>
  `The empty organization made when that account signed up was deleted too: ${names.join(", ")}.`;

/** "Email me the link again": what the page says after asking. */
export const LINK_SENT_AGAIN_MESSAGE = "If this invitation is still open, its link is on its way to the invited address.";
export const LINK_IN_LOG_AGAIN_MESSAGE = "This console has no email set up. Ask the person who invited you for the link.";
