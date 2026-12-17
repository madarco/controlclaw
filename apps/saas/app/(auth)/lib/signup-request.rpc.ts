import { publicProcedure } from "@/lib/orpc";
import { signupRequestInput } from "./signup-request.schema";
import { createSignupRequest } from "./signup-request.server";

/**
 * The sign-up form's fallback when the sign-up check flagged the browser and Turnstile has no keys:
 * email the person a link that finishes the sign-up (`docs/features/sign-up.md`). No sign-in, the same
 * limits per network and per address as the agents' endpoint, and the same answer whether or not the
 * address has an account.
 */
const sendToSelf = publicProcedure
  .input(signupRequestInput.pick({ email: true, name: true }))
  .handler(async ({ input, context }) => {
    const result = await createSignupRequest({ ...input, source: "self", headers: context.headers });
    return result.ok ? { ok: true as const } : result;
  });

export const signupRequestRouter = { sendToSelf };
