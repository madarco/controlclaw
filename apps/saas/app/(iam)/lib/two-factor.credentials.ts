import "server-only";
import { APIError } from "better-auth/api";
import { requireCurrentCode, TwoFactorCodeError } from "./two-factor.server";
import { hasTwoFactorEnabled } from "./two-factor.server";

/**
 * The check in front of adding or removing a passkey.
 *
 * A passkey is a second factor: it signs in without a challenge, and it satisfies the
 * organization-wide requirement. So minting one is enrolling a factor, and on an account that
 * already has two-factor on, letting a bare session do that would be a way to keep access for
 * ever — register an authenticator of your own and sign in as that person from then on, never
 * knowing their password or their TOTP secret. That is the same reasoning that put turning
 * two-factor off and replacing the backup codes behind a code.
 *
 * Only accounts that *have* an authenticator app are asked. One with no second factor has nothing
 * to prove, and its first passkey is ordinary enrolment. An account whose only factor is a passkey
 * is the case this does not cover — proving it would mean a second WebAuthn ceremony in front of
 * the first — and it is written up in `docs/features/two-factor.md` rather than glossed over.
 *
 * Lives in its own small module so `lib/auth.two-factor.ts`, which Better Auth loads while it is
 * building itself, can reach it with a dynamic import instead of pulling the whole server module
 * graph into that cycle.
 */
export async function requireCurrentCodeIfEnrolled(input: {
  userId: string;
  code: string | null;
  headers: Headers;
}): Promise<void> {
  if (!(await hasTwoFactorEnabled(input.userId))) return;

  if (!input.code) {
    throw new APIError("BAD_REQUEST", {
      message: "Enter a code from your authenticator app to change your passkeys.",
      code: "TWO_FACTOR_CODE_REQUIRED",
    });
  }

  try {
    await requireCurrentCode({ userId: input.userId, code: input.code, headers: input.headers });
  } catch (error) {
    if (error instanceof TwoFactorCodeError) {
      throw new APIError(error.code === "locked" ? "TOO_MANY_REQUESTS" : "BAD_REQUEST", {
        message: error.message,
        code: "TWO_FACTOR_CODE_INVALID",
      });
    }
    throw error;
  }
}
