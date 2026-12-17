import "server-only";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { checkBotId } from "botid/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { user } from "@/lib/db/schema/auth";
import { clientIp } from "@/lib/client-ip";
import { isE2eBuild } from "./e2e-build";
import { isProductionRuntime, isSelfHosted } from "./runtime-env";
import { decideHumanCheck, parseSignupRequestHeader, turnstileKeys, type BotVerdict, type TurnstileResult } from "@/app/(auth)/lib/human-check";
import { HUMAN_CHECK_REQUIRED, SIGNUP_REQUEST_HEADER, TURNSTILE_TOKEN_HEADER } from "@/app/(auth)/lib/human-check.shared";
import { admin } from "@/lib/admin/server";

// The sign-up funnel (docs/features/signup-funnel.md), through the admin seam: nothing in the open build.
const { attemptJourney, recordSignupStep, recordSignupSteps, rememberRequestJourney, requestJourney } = admin;

/**
 * Sign-ups need a browser and a person (`docs/features/sign-up.md`).
 *
 * Every call that can create an account goes through `decideHumanCheck` first: `/sign-up/email`, and
 * `/sign-in/magic-link` for an address with no account (the link creates it, and counts as the
 * emailed proof, so without Turnstile keys it goes through). Google and GitHub are
 * not checked here: their callback needs a person to get through the provider's own sign-in in a
 * browser, which a script alone cannot.
 *
 * Not checked:
 * - our own server-side `auth.api` calls (no `ctx.request`): they are past whatever check made them;
 * - CI's e2e build (`isE2eBuild`), whose specs sign up with `page.request`. The flag never holds on a
 *   Vercel production deployment or on a build whose app URL is not localhost.
 */

const CHECKED_PATHS = new Set(["/sign-up/email", "/sign-in/magic-link"]);
const OWN_REFUSALS = new Set([HUMAN_CHECK_REQUIRED, "SIGNUP_REQUEST_INVALID", "SIGNUP_REQUEST_ACCOUNT_EXISTS"]);

/** What BotID answered, for the funnel's record of the check (`docs/features/signup-funnel.md`). */
export type BotCheckDetail = {
  isHuman?: boolean;
  isBot?: boolean;
  isVerifiedBot?: boolean;
  bypassed?: boolean;
  verifiedBotName?: string;
  verifiedBotCategory?: string;
  classificationReason?: string;
  /** The check threw (no OIDC token, BotID down): the verdict is then `bot`. The error's first line. */
  error?: string;
  /** A development override (`HUMAN_CHECK_DEV_VERDICT`) or `next dev` answered, not BotID. */
  development?: boolean;
};

/**
 * BotID's verdict. Off Vercel it cannot run (it needs Vercel's OIDC token), except under `next dev`,
 * where it answers "human" unless `HUMAN_CHECK_DEV_VERDICT=bot` asks for the flagged path. On Vercel
 * an error is a "bot": the person still gets through with the confirm step, a script does not.
 */
export async function botCheck(env: Record<string, string | undefined> = process.env): Promise<{ verdict: BotVerdict; detail: BotCheckDetail }> {
  const development = env.NODE_ENV !== "production";
  if (!env.VERCEL && !development) return { verdict: "unavailable", detail: {} };
  try {
    const forced = !isProductionRuntime() && env.HUMAN_CHECK_DEV_VERDICT === "bot" ? "BAD-BOT" : undefined;
    const result = await checkBotId(forced ? { developmentOptions: { bypass: forced } } : undefined);
    const extra = result as { verifiedBotName?: string; verifiedBotCategory?: string; classificationReason?: string };
    const detail: BotCheckDetail = {
      isHuman: result.isHuman,
      isBot: result.isBot,
      isVerifiedBot: result.isVerifiedBot,
      bypassed: result.bypassed,
      ...(extra.verifiedBotName ? { verifiedBotName: extra.verifiedBotName } : {}),
      ...(extra.verifiedBotCategory ? { verifiedBotCategory: extra.verifiedBotCategory } : {}),
      ...(extra.classificationReason ? { classificationReason: extra.classificationReason } : {}),
      ...(development ? { development: true } : {}),
    };
    // A verified bot (a search engine) has no business creating an account either.
    return { verdict: result.isHuman && !result.isBot && !result.isVerifiedBot ? "human" : "bot", detail };
  } catch (error) {
    console.error("[human-check] BotID check failed; treating the call as flagged", error);
    const message = error instanceof Error ? error.message.split("\n")[0].slice(0, 200) : "unknown error";
    return { verdict: "bot", detail: { error: message } };
  }
}

export async function botVerdict(env: Record<string, string | undefined> = process.env): Promise<BotVerdict> {
  return (await botCheck(env)).verdict;
}

/** Ask Cloudflare whether the widget's token is good. Spent tokens and timeouts are a failure. */
export async function verifyTurnstile(token: string | null, secretKey: string, ip: string | null): Promise<TurnstileResult> {
  if (!token) return "none";
  try {
    const body = new URLSearchParams({ secret: secretKey, response: token });
    if (ip) body.set("remoteip", ip);
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body,
      signal: AbortSignal.timeout(8000),
    });
    const data = (await response.json()) as { success?: boolean };
    return data.success === true ? "passed" : "failed";
  } catch (error) {
    console.error("[human-check] Turnstile siteverify failed", error);
    return "failed";
  }
}

export function humanSignUpCheck(): BetterAuthPlugin {
  return {
    id: "human-sign-up-check",
    hooks: {
      before: [
        {
          matcher: (context) => Boolean(context.path && CHECKED_PATHS.has(context.path)),
          handler: createAuthMiddleware(async (ctx) => {
            // A self-hosted console has no bot checks: its sign-up is closed to all but invited
            // addresses (lib/self-hosted/signup-gate.server.ts).
            if (!ctx.request || isE2eBuild() || isSelfHosted()) return;
            const email = typeof ctx.body?.email === "string" ? ctx.body.email.trim().toLowerCase() : "";
            if (!email) return; // The endpoint's own validation refuses it.

            const existing = await db.query.user.findFirst({ where: eq(user.email, email), columns: { id: true } });
            // A magic link to an existing account signs in; it creates nothing.
            if (ctx.path === "/sign-in/magic-link" && existing) return;

            const { signupRequestEmailProof, claimSignupRequest } = await import("@/app/(auth)/lib/signup-request.server");
            const rawRequest = ctx.headers?.get(SIGNUP_REQUEST_HEADER);
            const request = ctx.path === "/sign-up/email" ? parseSignupRequestHeader(rawRequest) : null;
            if (rawRequest && ctx.path === "/sign-up/email" && !request) throw expiredLink();
            // A magic link creates the account only when it is opened from the inbox, so it is the same
            // proof as the emailed sign-up link.
            let emailProof = ctx.path === "/sign-in/magic-link";
            if (request) {
              const found = await signupRequestEmailProof({ ...request, email });
              if (!found) throw expiredLink();
              // Sign-up would refuse it anyway; refusing here keeps the link for a sign-in instead.
              if (existing)
                throw new APIError("BAD_REQUEST", {
                  code: "SIGNUP_REQUEST_ACCOUNT_EXISTS",
                  message: "This address already has an account. Sign in instead.",
                });
              emailProof = found.emailProof;
            }

            const keys = turnstileKeys(process.env, isProductionRuntime());
            const { verdict, detail } = await botCheck();
            const turnstileToken = ctx.headers?.get(TURNSTILE_TOKEN_HEADER) ?? null;
            const turnstile =
              verdict === "human" || !keys
                ? "none"
                : await verifyTurnstile(turnstileToken, keys.secretKey, ctx.headers ? clientIp(ctx.headers) : null);
            const decision = decideHumanCheck({ verdict, turnstileConfigured: Boolean(keys), turnstile, emailProof });
            // The funnel's journey for this attempt (docs/features/signup-funnel.md): handed to
            // `user.create.after`, which runs in this same request, and set as the cookie when new by
            // the auth route (`withJourneyCookie`): a cookie set here is dropped from the answer.
            const journey = await attemptJourney(ctx.headers, request?.id);
            rememberRequestJourney(ctx.request, email, journey, ctx.headers);
            await recordHumanCheck({
              journeyId: journey.id,
              headers: ctx.headers ?? null,
              method: ctx.path === "/sign-up/email" ? (request ? "email_link" : "email") : "magic_link",
              verdict,
              detail,
              decision,
              turnstile,
              turnstileConfigured: Boolean(keys),
              emailProof,
            });
            if (decision === "challenge") {
              throw new APIError("FORBIDDEN", {
                code: HUMAN_CHECK_REQUIRED,
                message:
                  turnstile === "failed"
                    ? "That check didn't go through. Try it once more."
                    : "Confirm you're human to create your account.",
                turnstileSiteKey: keys?.siteKey ?? null,
              });
            }

            // Last, so a refused call does not use the link up.
            if (request && !(await claimSignupRequest({ ...request, email }))) throw expiredLink();
          }),
        },
      ],
      after: [
        {
          // A sign-up the endpoint refused (an address with an account, a short password), for the funnel.
          matcher: (context) => context.path === "/sign-up/email",
          handler: createAuthMiddleware(async (ctx) => {
            if (!ctx.request) return;
            const returned = ctx.context.returned;
            if (!(returned instanceof APIError)) return;
            const code = String((returned.body as { code?: unknown } | undefined)?.code ?? returned.status);
            if (code === HUMAN_CHECK_REQUIRED) return; // Recorded as `challenged` by the before hook.
            await recordSignupStep("signup_refused", { journeyId: requestJourney(ctx.request), headers: ctx.headers ?? null, detail: { code } });
          }),
        },
        {
          matcher: (context) => context.path === "/sign-up/email",
          handler: createAuthMiddleware(async (ctx) => {
            if (!ctx.request) return;
            const request = parseSignupRequestHeader(ctx.headers?.get(SIGNUP_REQUEST_HEADER));
            const email = typeof ctx.body?.email === "string" ? ctx.body.email : "";
            if (!request || !email) return;
            const { linkSignupRequestUser, releaseSignupRequest } = await import("@/app/(auth)/lib/signup-request.server");
            // After hooks run on a refusal too: one the endpoint made (a bad password, a database
            // error) gives the link back.
            const returned = ctx.context.returned;
            if (returned instanceof APIError) {
              // The before hook's own refusals claimed nothing; releasing then could hand back a link
              // another call is using.
              if (!OWN_REFUSALS.has(String((returned.body as { code?: unknown } | undefined)?.code))) await releaseSignupRequest(request.id);
            } else await linkSignupRequestUser(request.id, email);
          }),
        },
      ],
    },
  };
}

function expiredLink() {
  return new APIError("BAD_REQUEST", {
    code: "SIGNUP_REQUEST_INVALID",
    message: "This sign-up link was already used or has expired. Ask for a new one.",
  });
}

/**
 * The funnel's record of one pass through the check (`docs/features/signup-funnel.md`): the sign-up
 * sent, BotID's answer and the decision, Turnstile's result, and the confirm step when it is shown.
 * `proofAttached` says whether the browser's BotID script put its proof on the call: a real browser
 * without it was flagged because the script never ran, not because of how it looked.
 */
async function recordHumanCheck(input: {
  journeyId: string;
  headers: Headers | null;
  method: "email" | "email_link" | "magic_link";
  verdict: BotVerdict;
  detail: BotCheckDetail;
  decision: "allow" | "challenge";
  turnstile: TurnstileResult;
  turnstileConfigured: boolean;
  emailProof: boolean;
}): Promise<void> {
  // One write for all of them: this runs before the sign-up call answers.
  await recordSignupSteps(
    [
      { step: "signup_submitted", detail: { method: input.method } },
      {
        step: "bot_check",
        detail: {
          verdict: input.detail.error ? "error" : input.verdict,
          decision: input.decision,
          proofAttached: Boolean(input.headers?.get("x-is-human")),
          emailProof: input.emailProof,
          ...input.detail,
        },
      },
      ...(input.turnstile !== "none" ? [{ step: "turnstile" as const, detail: { result: input.turnstile } }] : []),
      ...(input.decision === "challenge"
        ? [{ step: "challenged" as const, detail: { mode: input.turnstileConfigured ? "turnstile" : "email_link", retry: input.turnstile !== "none" } }]
        : []),
    ],
    { journeyId: input.journeyId, headers: input.headers },
  );
}
