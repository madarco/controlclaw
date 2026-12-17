import { z } from "zod";

/** What an agent sends to start a sign-up for a person (`docs/features/sign-up.md`). */
export const signupRequestInput = z.object({
  email: z.string().trim().toLowerCase().email().max(254).describe("The person's email address. The link goes there."),
  name: z.string().trim().min(1).max(100).describe("The person's full name. They can change it before creating the account."),
  requestedBy: z
    .string()
    .trim()
    .max(60)
    .optional()
    .describe("Who is asking, in a few words (\"Claude\", \"Acme's support agent\"). Shown to the person."),
});
export type SignupRequestInput = z.infer<typeof signupRequestInput>;

export const signupRequestStatusInput = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/).describe("The id returned when the sign-up was requested."),
});

/** What the agent gets back. Never the emailed secret, never whether the address has an account. */
export type SignupRequestCreated = {
  ok: true;
  id: string;
  /** The page the person opens. The agent may pass it on; the emailed link is the same page with a secret. */
  link: string;
  expiresAt: string;
  next: string;
};

export type SignupRequestState = "pending" | "completed" | "expired";

export type SignupRequestRefusal = { ok: false; error: "rate_limited" | "invalid" | "closed"; message: string };

export const SIGNUP_REQUEST_TTL_MS = 60 * 60 * 1000;

/** At most this many requests per network, and per address, in each window. */
export const SIGNUP_REQUEST_LIMITS = {
  ip: [
    { windowMs: 60 * 60 * 1000, max: 5 },
    { windowMs: 24 * 60 * 60 * 1000, max: 20 },
  ],
  email: [{ windowMs: 24 * 60 * 60 * 1000, max: 3 }],
} as const;

/** What the agent is told to do after asking. One place, so the HTTP and MCP answers say the same. */
export function signupRequestNext(baseUrl: string): string {
  return (
    "We emailed a link to that address. Ask the person to open it (or the link above) in their browser and press Create my account. " +
    "Nothing is created until they do. Poll the status with the id; when it says completed, connect to the ControlClaw MCP server " +
    `(${baseUrl}/api/mcp) with OAuth: the person approves it in the same browser. You never need their password.`
  );
}
