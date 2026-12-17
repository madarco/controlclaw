/**
 * The pure rules of the sign-up check (`docs/features/sign-up.md`), so they can be tested without
 * BotID, Cloudflare or a database. The wiring is `lib/auth.human-check.ts`.
 */

/**
 * What BotID said. `unavailable` is a deployment where BotID cannot run at all (off Vercel: a
 * self-hosted `next start`). On Vercel a failed check is `bot`, never `unavailable`, so an outage or a
 * missing OIDC token sends people to the confirm step instead of letting scripts through.
 */
export type BotVerdict = "human" | "bot" | "unavailable";

export type TurnstileResult = "passed" | "failed" | "none";

export type HumanCheckInput = {
  verdict: BotVerdict;
  /** Whether Turnstile has keys here: test keys outside production, the owner's in production. */
  turnstileConfigured: boolean;
  turnstile: TurnstileResult;
  /** The call carries a secret that only went to the address being signed up. */
  emailProof: boolean;
};

/**
 * Let the call through, or ask for the confirm step.
 *
 * - BotID says human: through. The usual case, with nothing shown.
 * - A Turnstile token that Cloudflare accepted: through.
 * - No Turnstile keys: a link that went to the inbox stands
 *   in for it. A script alone has no inbox to read, so it is still refused; a person is sent the link.
 *   A deployment with no BotID and no Turnstile (self-hosted) lets the call through, as before.
 * - Anything else: the confirm step.
 */
export function decideHumanCheck(input: HumanCheckInput): "allow" | "challenge" {
  if (input.verdict === "human") return "allow";
  if (input.turnstile === "passed") return "allow";
  if (!input.turnstileConfigured && (input.emailProof || input.verdict === "unavailable")) return "allow";
  return "challenge";
}

/** Cloudflare's published test keys: the widget always passes, and siteverify accepts its token. */
export const TURNSTILE_TEST_KEYS = {
  siteKey: "1x00000000000000000000AA",
  secretKey: "1x0000000000000000000000000000000AA",
} as const;

type Env = Record<string, string | undefined>;

/**
 * Turnstile's keys: the owner's when both are set, Cloudflare's test keys outside production, and
 * none in production without keys (the email link stands in, see `decideHumanCheck`).
 * `TURNSTILE_SITE_KEY=off` means none anywhere, so the no-keys path can be tried on a preview.
 */
export function turnstileKeys(env: Env, production: boolean): { siteKey: string; secretKey: string } | null {
  const siteKey = env.TURNSTILE_SITE_KEY?.trim();
  const secretKey = env.TURNSTILE_SECRET_KEY?.trim();
  if (siteKey === "off") return null;
  if (siteKey && secretKey) return { siteKey, secretKey };
  return production ? null : { ...TURNSTILE_TEST_KEYS };
}

/** `<id>` or `<id>.<secret>` from the sign-up request header. Null when it is neither. */
export function parseSignupRequestHeader(value: string | null | undefined): { id: string; secret: string | null } | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const [id, secret, ...rest] = trimmed.split(".");
  if (rest.length || !/^[A-Za-z0-9_-]{16,64}$/.test(id)) return null;
  if (secret === undefined) return { id, secret: null };
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(secret)) return null;
  return { id, secret };
}
