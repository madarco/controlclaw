import * as z from "zod";

/**
 * The page views the sign-up pages report (`POST /api/signup-funnel/view`, docs/features/signup-funnel.md).
 * Nothing else is taken from the browser.
 */
export const signupViewSchema = z.discriminatedUnion("page", [
  z.object({ page: z.literal("register") }),
  z.object({ page: z.literal("onboarding_step"), step: z.enum(["agent", "recovery", "plan"]) }),
  /** `secret`: the inbox half of the link, when the page has it. Only with it does the view join the link's journey. */
  z.object({ page: z.literal("email_link"), requestId: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/), secret: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/).nullable() }),
  z.object({ page: z.literal("checkout_return"), result: z.enum(["success", "cancel"]) }),
]);
export type SignupView = z.infer<typeof signupViewSchema>;
