import { isProductionDeployment } from "./runtime-env";

/**
 * The production build CI runs the Playwright suite against (`scripts/ci-env.sh` sets
 * `NEXT_PUBLIC_CONTROLCLAW_E2E_BUILD=true` before `next build`). Three things differ there, and only
 * there:
 *
 * - the `/demo/*` pages are served (`proxy.ts`), since most specs drive the components through them;
 * - better-auth's rate limit is off (`lib/auth.ts`): the suite signs in with a magic link dozens of
 *   times from one address, and the sign-in rule allows three per ten seconds;
 * - Sentry is off: the errors are the tests' own, and would land in production's project.
 *
 * The flag counts only for a build whose app URL is on localhost, and never on a Vercel production
 * deployment, so a deployed build that picked it up by mistake (a `.env` written by ci-env.sh) keeps
 * all three. `NEXT_PUBLIC_` because the browser's Sentry needs it too; it is fixed at build time.
 */
function appUrlIsLocal(): boolean {
  try {
    const host = new URL(process.env.NEXT_PUBLIC_APP_URL ?? "").hostname;
    return host === "localhost" || host === "127.0.0.1";
  } catch {
    return false;
  }
}

const flag =
  process.env.NEXT_PUBLIC_CONTROLCLAW_E2E_BUILD === "true" && appUrlIsLocal() && !isProductionDeployment();

/** Whether this is CI's e2e build. */
export function isE2eBuild(): boolean {
  return flag;
}

/**
 * Sentry reports from deployed builds that name a project: not `next dev`, not CI's e2e build, and
 * only with `NEXT_PUBLIC_SENTRY_DSN` set. The DSN is not in the code: the cloud sets it (Vercel env),
 * so a self-hosted console, the console image and any build of the open source tree send nothing,
 * on the server and in the browser (the variable is fixed into the browser's code at build time).
 */
export const sentryEnabled = process.env.NODE_ENV !== "development" && !flag && !!process.env.NEXT_PUBLIC_SENTRY_DSN;
