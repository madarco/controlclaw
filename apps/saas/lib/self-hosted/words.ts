/**
 * What a self-hosted console says (docs/features/self-hosted.md). Plain strings, safe in client code.
 */

/** Creating a second organization. */
export const ONE_ORGANIZATION_MESSAGE = "This console has one organization. Invite people to it from Settings → Members.";

/** Somebody with no invitation tries to create an account. */
export const SIGNUP_CLOSED_MESSAGE = "Sign-up is closed on this console. Ask an owner or admin to invite you.";
export const SIGNUP_CLOSED_CODE = "SIGNUP_CLOSED";

/** The setup page, after somebody has finished it. */
export const SETUP_DONE_MESSAGE = "This console is already set up. Sign in instead.";

/** A setup token that is wrong, or not the newest one. */
export const SETUP_TOKEN_WRONG_MESSAGE = "That setup token is wrong or no longer works. Copy the newest one from the console's log.";

/** Where a link went when the console has no email set up. */
export const LINK_IN_LOG_MESSAGE = "This console has no email set up, so nothing was sent. The link is in the console's log.";

/** The header a password sign-up from the invitation page carries: `<invitation id>:<key>`, the key from the link. */
export const INVITATION_HEADER = "x-controlclaw-invitation";
