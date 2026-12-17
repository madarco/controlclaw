import "server-only";
import { db } from "@/lib/db";
import { user } from "@/lib/db/schema/auth";
import { isSelfHosted } from "@/lib/runtime-env";
import { hasSetupToken, issueSetupToken } from "./setup-token.server";

/**
 * Whether a self-hosted console still needs its first run (docs/features/self-hosted.md). Apart from
 * `first-run.server.ts` so the start-up check does not load `lib/auth` and everything behind it.
 */

/** True on a self-hosted console whose database has no user yet. Never true in the cloud. */
export async function needsSetup(): Promise<boolean> {
  if (!isSelfHosted()) return false;
  const [row] = await db.select({ id: user.id }).from(user).limit(1);
  return !row;
}

/**
 * At start (instrumentation) and on a visit to `/setup`: print a setup token when the console still
 * needs one. At start a new one is always printed, so the newest line in the log is the one to use.
 */
export async function announceSetup(options: { always?: boolean } = {}): Promise<void> {
  if (!(await needsSetup())) return;
  if (options.always || !hasSetupToken()) issueSetupToken();
}
