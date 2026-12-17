import { z } from "zod";

/**
 * Shapes shared between the browser and the server for Settings → Security. Kept apart from
 * `two-factor.rpc.ts`, which imports server-only code and so cannot be pulled into a client
 * component.
 */

/** A TOTP code as an authenticator app renders it. */
export const totpCodeSchema = z
  .string()
  .trim()
  // Authenticator apps and password managers commonly paste "123 456".
  .transform((value) => value.replace(/\s+/g, ""))
  .pipe(z.string().regex(/^\d{6}$/, "Enter the 6-digit code from your authenticator app"));

/**
 * A backup code. Better Auth generates them as two dash-joined groups, and people paste them with
 * whatever spacing they were copied with, so only the surrounding whitespace is stripped.
 */
export const backupCodeSchema = z.string().trim().min(1, "Enter one of your backup codes");

export const setOrgTwoFactorRequirementSchema = z.object({
  required: z.boolean(),
});

export const resetMemberTwoFactorSchema = z.object({
  userId: z.string().min(1),
});

/**
 * What the browser reports back after Better Auth has turned two-factor on for the caller. Turning
 * it off and regenerating backup codes do NOT come through here — they run server-side (see
 * `two-factor.rpc.ts`), so they report themselves. "reset" is an operator action, via the admin panel.
 */
export const twoFactorChangeSchema = z.object({
  change: z.enum(["enabled"]),
});

/**
 * Turning two-factor off. The code is required and checked on the server: the dialog asking for one
 * is not a control unless the thing behind it verifies it. The password is sent only by accounts
 * that have one.
 */
export const disableTwoFactorSchema = z.object({
  code: totpCodeSchema,
  password: z.string().min(1).optional(),
});

/**
 * Replacing the backup codes. A current code is required, for the same reason turning two-factor
 * off needs one — and a sharper one: a fresh set of backup codes *is* a working second factor, so an
 * unchecked call would hand whoever made it a way past the challenge from their own browser.
 */
export const regenerateBackupCodesSchema = z.object({
  code: totpCodeSchema,
  password: z.string().min(1).optional(),
});

/**
 * How many backup codes are left. "unreadable" is deliberately not folded into "none": a stored
 * payload that will not decrypt means the codes may well exist and simply cannot be counted, and
 * telling somebody they have none when they might have ten is the wrong way round for a thing they
 * would only reach for on the day they had lost their phone.
 */
export type BackupCodeCount =
  | { state: "none" }
  | { state: "unreadable" }
  | { state: "counted"; remaining: number };

/** One row of the "who has it on" table on the organization's security settings. */
export type MemberTwoFactorStatus = {
  userId: string;
  name: string;
  email: string;
  role: string;
  twoFactorEnabled: boolean;
  passkeyCount: number;
  /** Either an authenticator app or a passkey — what the organization requirement actually asks for. */
  hasSecondFactor: boolean;
};

/** What the security settings page needs to render, in one payload. */
export type SecurityOverview = {
  twoFactorEnabled: boolean;
  /** True when this account has a password, and so must re-enter it to change anything. */
  hasPassword: boolean;
  backupCodes: BackupCodeCount;
  passkeys: SecurityPasskey[];
  organization: {
    requireTwoFactor: boolean;
    /** Only an owner may change the requirement. */
    canManageRequirement: boolean;
    members: MemberTwoFactorStatus[];
  };
};

export type SecurityPasskey = {
  id: string;
  name: string | null;
  createdAt: Date;
  deviceType: string;
  backedUp: boolean;
  aaguid: string | null;
};
