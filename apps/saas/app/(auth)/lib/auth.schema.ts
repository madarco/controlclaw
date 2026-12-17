import { z } from "zod";
import { SOCIAL_PROVIDER_IDS } from "@/lib/social-providers.shared";
export const signInInput = z.object({
  email: z.string().trim().email(),
  password: z.string().min(8).max(128),
});
/** The WebMCP sign-up fills these; the password is the person's to type (docs/features/sign-up.md). */
export const signUpInput = signInInput.pick({ email: true }).extend({
  name: z.string().trim().min(1).max(120),
});
export const magicLinkInput = signInInput.pick({ email: true });
export const socialSignInInput = z.object({ provider: z.enum(SOCIAL_PROVIDER_IDS) });
