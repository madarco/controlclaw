import "server-only";
import { eq, notExists } from "drizzle-orm";
import { auth, ensureOrganizationForUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { member, organization, user } from "@/lib/db/schema/auth";
import { isAPIError } from "better-auth/api";
import { isSelfHosted } from "@/lib/runtime-env";
import { clearSetupToken, setupTokenMatches } from "./setup-token.server";
import { needsSetup } from "./setup-state.server";
import { asSetup } from "./signup-gate.server";
import { SETUP_DONE_MESSAGE, SETUP_TOKEN_WRONG_MESSAGE } from "./words";

/**
 * The first run of a self-hosted console (docs/features/self-hosted.md): on an empty database the
 * console shows `/setup`, where the first person creates their account and the one organization and
 * becomes its owner. After that the page is gone and people come in by invitation.
 */

export class SetupError extends Error {}

export type SetupInput = { token: string; name: string; email: string; password: string; organizationName: string };

/** One setup at a time in this process; the second finds the first's account and stops. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Create the first account and the organization. Refuses once any user exists, and without the
 * newest setup token. The caller signs the person in afterwards with the password they chose.
 */
export function completeSetup(input: SetupInput): Promise<{ userId: string; organizationId: string }> {
  const run = queue.then(async () => {
    if (!isSelfHosted() || !(await needsSetup())) throw new SetupError(SETUP_DONE_MESSAGE);
    if (!setupTokenMatches(input.token)) throw new SetupError(SETUP_TOKEN_WRONG_MESSAGE);

    const email = input.email.trim().toLowerCase();
    let created: { id: string; email: string; name: string } | undefined;
    let organizationId = "";
    await asSetup({ email, organizationName: input.organizationName.trim() }, async () => {
      try {
        await auth.api.signUpEmail({ body: { email, password: input.password, name: input.name.trim() } });
      } catch (error) {
        // better-auth's own refusals (a short password, a bad address) are written for people;
        // anything else is not shown.
        const refusal = isAPIError(error) && error.statusCode >= 400 && error.statusCode < 500 && error.message;
        throw new SetupError(refusal || "Couldn’t create the account. Check the console's log and try again.", { cause: error });
      }
      created = await db.query.user.findFirst({ where: eq(user.email, email), columns: { id: true, email: true, name: true } });
      if (!created) throw new SetupError("Couldn’t create the account. Check the console's log and try again.");
      // better-auth runs its own `user.create.after` once the call has returned, outside this
      // context; the organization is made here, where the setup's name is known.
      try {
        await ensureOrganizationForUser(created);
        const membership = await db.query.member.findFirst({ where: eq(member.userId, created.id), columns: { id: true, organizationId: true } });
        if (!membership) throw new Error("the organization was not created");
        organizationId = membership.organizationId;
      } catch (error) {
        // An account with no organization can never sign in, and its existence closes `/setup`.
        // Take it back, so the setup can simply be run again.
        console.error("[setup] creating the organization failed; removing the new account so the setup can run again", error);
        await db.delete(user).where(eq(user.id, created!.id));
        // An organization made before the failure has no member now; left behind, it would stop the
        // next setup from making its own (one organization per console).
        await db.delete(organization).where(notExists(db.select({ id: member.id }).from(member).where(eq(member.organizationId, organization.id))));
        throw new SetupError("Couldn’t create the organization. Check the console's log and try again.", { cause: error });
      }
    });
    clearSetupToken();
    console.log("[setup] the first account and the organization were created; /setup is closed");
    return { userId: created!.id, organizationId };
  });
  queue = run.catch(() => undefined);
  return run;
}
