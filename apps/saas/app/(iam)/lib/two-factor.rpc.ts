import { ORPCError } from "@orpc/server";
import { authedProcedure } from "@/lib/orpc";
import { auth, notifyTwoFactorChanged } from "@/lib/auth";
import { emit } from "@/lib/events";
import {
  disableTwoFactorSchema,
  regenerateBackupCodesSchema,
  setOrgTwoFactorRequirementSchema,
  twoFactorChangeSchema,
} from "./two-factor.schema";
import {
  getSecurityOverview,
  hasTwoFactorEnabled,
  organizationRequiresTwoFactor,
  recentlyRecordedTwoFactorEnabled,
  requireCurrentCode,
  setOrganizationTwoFactorRequirement,
  TwoFactorCodeError,
  TwoFactorPolicyError,
} from "./two-factor.server";

/**
 * Settings → Security.
 *
 * Turning two-factor **on** happens directly between the browser and Better Auth: only the library
 * ever holds the secret, and routing enrolment through here would mean this app handling a TOTP
 * secret it has no reason to see. `recordChange` is then told about it, so the activity row and the
 * email still happen.
 *
 * Turning it **off**, and replacing the backup codes, go the other way round — through here, with
 * the Better Auth endpoints refused to the browser entirely (`guardTwoFactorChanges` in
 * `lib/auth.two-factor.ts`). Those two weaken an account, and Better Auth checks only the password
 * on them; with `allowPasswordless: true`, an account that never set a password has nothing checked
 * at all, so a stolen session could switch two-factor off with an empty request. The code check
 * below is what actually stops that, rather than the dialog that asks for one.
 */

/** Everything the security settings page renders. */
const overview = authedProcedure.handler(async ({ context }) =>
  getSecurityOverview({
    userId: context.session.userId,
    organizationId: context.session.organizationId,
    role: context.session.memberRole,
  }),
);

/** Owners only: require two-factor from everyone in this organization. */
const setRequirement = authedProcedure
  .input(setOrgTwoFactorRequirementSchema)
  .handler(async ({ input, context }) => {
    try {
      return await setOrganizationTwoFactorRequirement({
        organizationId: context.session.organizationId,
        actorUserId: context.session.userId,
        role: context.session.memberRole,
        required: input.required,
      });
    } catch (error) {
      if (error instanceof TwoFactorPolicyError) {
        throw new ORPCError(error.code === "forbidden" ? "FORBIDDEN" : "BAD_REQUEST", { message: error.message });
      }
      throw error;
    }
  });

/**
 * Record that this account turned two-factor on, and tell its owner by email.
 *
 * Reporting, not authorization: it only ever writes about the caller's own account, and the change
 * it describes has already happened in Better Auth.
 */
const recordChange = authedProcedure.input(twoFactorChangeSchema).handler(async ({ input, context }) => {
  /**
   * Check it actually happened. This is the browser telling us about a change it made through
   * Better Auth, and taking its word would let any session write "two-factor is on" rows and fire
   * the email that goes with them, over and over, without ever enrolling.
   */
  if (!(await hasTwoFactorEnabled(context.session.userId))) {
    throw new ORPCError("BAD_REQUEST", { message: "Two-step sign-in isn’t on for this account." });
  }

  /**
   * And check it has not already been recorded. "Is it on" is not "did it just change": without
   * this, a session on an account that already has two-factor could call this in a loop and turn
   * one email template into an unbounded send, with an activity feed to match.
   */
  if (await recentlyRecordedTwoFactorEnabled(context.session.userId)) {
    return { ok: true as const, alreadyRecorded: true };
  }

  await emit({
    type: "iam.two_factor.enabled",
    organizationId: context.session.organizationId,
    actorUserId: context.session.userId,
    payload: { change: input.change },
  });
  await notifyTwoFactorChanged(context.session.userId, "enabled");
  return { ok: true as const, alreadyRecorded: false };
});

/**
 * Turn two-factor off for the caller, after checking a current code.
 *
 * The order is the point: the code is verified first, and only then is the switch thrown. A caller
 * who cannot produce a code — which is what somebody with nothing but a stolen session cookie looks
 * like — never reaches the second call.
 */
const disable = authedProcedure.input(disableTwoFactorSchema).handler(async ({ input, context }) => {
  const headers = context.headers;

  /**
   * Not while the organization insists on it. `setOrganizationTwoFactorRequirement` goes out of its
   * way to stop an owner turning the requirement on without a second factor, because that would
   * lock them out; letting them take the factor off afterwards arrives at the same place by the
   * other road — gated on every page, and unable to reach the switch that would undo it.
   */
  if (await organizationRequiresTwoFactor(context.session.organizationId)) {
    throw new ORPCError("BAD_REQUEST", {
      message:
        "Your organization requires two-step sign-in, so it can’t be turned off here. An owner can lift the requirement first.",
    });
  }

  await checkCode(context.session.userId, input.code, headers);

  try {
    await auth.api.disableTwoFactor({
      body: input.password ? { password: input.password } : ({} as { password: string }),
      headers,
    });
  } catch (error) {
    // Better Auth's own message here is about the password; keep its meaning, not its wording.
    throw new ORPCError("BAD_REQUEST", {
      message: input.password ? "That password wasn’t right." : "Two-step sign-in couldn’t be turned off.",
      cause: error,
    });
  }

  await emit({
    type: "iam.two_factor.disabled",
    organizationId: context.session.organizationId,
    actorUserId: context.session.userId,
    payload: { change: "disabled" },
  });
  await notifyTwoFactorChanged(context.session.userId, "disabled");
  return { ok: true as const };
});

/**
 * Replace every backup code, and hand the new set back once.
 *
 * Server-side so the old set cannot be burned silently: this is the only place that writes the
 * activity row and sends the email, and the browser cannot reach the Better Auth endpoint directly.
 */
const regenerateBackupCodes = authedProcedure
  .input(regenerateBackupCodesSchema)
  .handler(async ({ input, context }) => {
    // A new set of backup codes is a working second factor. Handing one out on nothing but a
    // session cookie would be a way past the challenge, not merely a nuisance for the real owner.
    await checkCode(context.session.userId, input.code, context.headers);

    let backupCodes: string[];
    try {
      const result = (await auth.api.generateBackupCodes({
        body: input.password ? { password: input.password } : ({} as { password: string }),
        headers: context.headers,
      })) as { backupCodes?: string[] };
      backupCodes = result?.backupCodes ?? [];
    } catch (error) {
      throw new ORPCError("BAD_REQUEST", {
        message: input.password ? "That password wasn’t right." : "New codes couldn’t be generated.",
        cause: error,
      });
    }

    await emit({
      type: "iam.two_factor.backup_codes_regenerated",
      organizationId: context.session.organizationId,
      actorUserId: context.session.userId,
      payload: { count: backupCodes.length },
    });
    await notifyTwoFactorChanged(context.session.userId, "backup_codes_regenerated");
    return { backupCodes };
  });

/**
 * The shared "prove it is still you" step in front of anything that weakens an account, with the
 * rate limit Better Auth does not apply to a verification made with a live session.
 */
export async function checkCode(userId: string, code: string, headers: Headers): Promise<void> {
  try {
    await requireCurrentCode({ userId, code, headers });
  } catch (error) {
    if (error instanceof TwoFactorCodeError) {
      throw new ORPCError(error.code === "locked" ? "TOO_MANY_REQUESTS" : "BAD_REQUEST", { message: error.message });
    }
    throw error;
  }
}

export const twoFactorRouter = {
  overview,
  setRequirement,
  recordChange,
  disable,
  regenerateBackupCodes,
};
