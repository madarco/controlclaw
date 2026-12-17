import { z } from "zod";
import { totpCodeSchema } from "./two-factor.schema";

/** Settings → Security, Password. Shared by the dialog and `password.rpc.ts`. */

export const newPasswordSchema = z.string().min(8, "Use at least 8 characters").max(128, "Use at most 128 characters");

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, "Enter your current password").max(128),
  newPassword: newPasswordSchema,
  /** A current code, when the account has two-factor on. */
  code: totpCodeSchema.optional(),
});

export const setPasswordSchema = z.object({
  newPassword: newPasswordSchema,
  code: totpCodeSchema.optional(),
});
