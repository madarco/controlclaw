/**
 * What to show someone whose code was refused.
 *
 * Better Auth's own wording ("Invalid code") is accurate and useless: at the moment a code is
 * refused the reader needs to know whether to try the next one, wait, or reach for a backup code,
 * and those are three different situations behind one message. So the library's `code` is mapped
 * here and its `message` is only ever a last resort.
 *
 * Shared by the enrolment dialog and the sign-in challenge so the two never disagree about what a
 * refusal means.
 */

/** The error shape the Better Auth client hands back. */
export type TwoFactorError = { message?: string; code?: string } | null | undefined;

export function twoFactorErrorMessage(error: TwoFactorError, context: "enroll" | "challenge"): string {
  const code = error?.code ?? "";

  if (/TOO_MANY_ATTEMPTS/i.test(code)) {
    return "Too many tries on this sign-in. Start again from the sign-in page.";
  }
  if (/LOCKED/i.test(code)) {
    return "Too many wrong codes, so this account is locked for a few minutes. Try again shortly.";
  }
  if (/INVALID_BACKUP_CODE/i.test(code)) {
    return "That backup code didn’t work. Each one works only once, so try another.";
  }
  if (/INVALID_TWO_FACTOR_COOKIE/i.test(code)) {
    return "This sign-in took too long. Go back and sign in again.";
  }
  if (/INVALID_CODE|INVALID_OTP/i.test(code)) {
    return context === "enroll"
      ? "That code did not match. Check that your phone’s clock is right, then try the next code your app shows."
      : "That code did not match. Try the next one your app shows.";
  }

  return error?.message || "That code did not match. Try the next one your app shows.";
}
