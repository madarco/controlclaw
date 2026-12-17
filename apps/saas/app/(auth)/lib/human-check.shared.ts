/**
 * The parts of the sign-up check the browser needs too (`docs/features/sign-up.md`). The server side
 * is `lib/auth.human-check.ts`.
 */

/** The code better-auth answers with when a sign-up needs the "Confirm you're human" step. */
export const HUMAN_CHECK_REQUIRED = "HUMAN_CHECK_REQUIRED";

/** The Turnstile token the page got from the widget, sent with the retried call. */
export const TURNSTILE_TOKEN_HEADER = "x-turnstile-token";

/**
 * The sign-up request the call finishes: `<id>` from the link an agent was given, or `<id>.<secret>`
 * from the link that went to the inbox. Only the second one counts as a check while Turnstile has no
 * keys.
 */
export const SIGNUP_REQUEST_HEADER = "x-signup-request";

/** The auth calls BotID's client attaches its proof to (`instrumentation-client.ts`). */
export const BOTID_PROTECTED_ROUTES = [
  { path: "/api/auth/sign-up/email", method: "POST" },
  { path: "/api/auth/sign-in/magic-link", method: "POST" },
  { path: "/api/auth/sign-in/email", method: "POST" },
];

/** What the refused call carries besides its code: how the page can confirm the person. */
export type HumanCheckChallenge = {
  code: typeof HUMAN_CHECK_REQUIRED;
  message: string;
  /** Turnstile's site key, or null when there is none (production before the owner adds keys). */
  turnstileSiteKey: string | null;
};

/** The challenge out of a better-auth client error, or null when the error is something else. */
export function humanCheckChallenge(error: unknown): HumanCheckChallenge | null {
  if (!error || typeof error !== "object") return null;
  const e = error as { code?: unknown; message?: unknown; turnstileSiteKey?: unknown };
  if (e.code !== HUMAN_CHECK_REQUIRED) return null;
  return {
    code: HUMAN_CHECK_REQUIRED,
    message: typeof e.message === "string" ? e.message : "Confirm you're human to continue.",
    turnstileSiteKey: typeof e.turnstileSiteKey === "string" && e.turnstileSiteKey ? e.turnstileSiteKey : null,
  };
}
