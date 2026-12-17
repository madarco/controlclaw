import { ORPCError } from "@orpc/server";
import { and, count, eq, gt, ne } from "drizzle-orm";
import { authedProcedure } from "@/lib/orpc";
import { auth } from "@/lib/auth";
import { notifyPasswordChanged, recordPasswordChange } from "@/lib/auth.password";
import { db, cuid } from "@/lib/db";
import { account, session, verification } from "@/lib/db/schema/auth";
import { changePasswordSchema, setPasswordSchema } from "./password.schema";
import { hasTwoFactorEnabled } from "./two-factor.server";
import { checkCode } from "./two-factor.rpc";

/**
 * Settings → Security, Password (docs/features/sign-in.md, "Passwords"). better-auth's
 * `/change-password` is refused to the browser (`lib/auth.password.ts`) and `/set-password` is
 * server-only, so both go through here: a current code when the account has two-factor on, as for
 * the other changes on that page, a record on Activity and an email.
 *
 * Not offered to MCP clients or agents: a password should not pass through an AI client.
 */

/** Wrong current passwords allowed in a window, here: better-auth's limiter sees only HTTP calls. */
const MAX_WRONG_PASSWORDS = 10;
const WRONG_PASSWORD_WINDOW_MS = 15 * 60 * 1000;
const attemptsKey = (userId: string) => `cc-password-attempts:${userId}`;

/** One row per wrong password, counted: calls made at once each add their own row. */
async function wrongPasswordsSoFar(userId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(verification)
    .where(and(eq(verification.identifier, attemptsKey(userId)), gt(verification.expiresAt, new Date())));
  return row?.n ?? 0;
}

async function countWrongPassword(userId: string): Promise<void> {
  await db.insert(verification).values({ id: cuid(), identifier: attemptsKey(userId), value: "1", expiresAt: new Date(Date.now() + WRONG_PASSWORD_WINDOW_MS) });
}

async function hasPassword(userId: string): Promise<boolean> {
  const row = await db.query.account.findFirst({ where: and(eq(account.userId, userId), eq(account.providerId, "credential")), columns: { password: true } });
  return Boolean(row?.password);
}

function personOnly(context: { principal?: unknown }) {
  if (context.principal) throw new ORPCError("FORBIDDEN", { message: "Passwords are changed in the console, in Settings, Security." });
}

async function codeIfEnrolled(userId: string, code: string | undefined, headers: Headers) {
  if (!(await hasTwoFactorEnabled(userId))) return;
  if (!code) throw new ORPCError("BAD_REQUEST", { message: "Enter a code from your authenticator app." });
  await checkCode(userId, code, headers);
}

/** Change the password, with the current one. Other devices are signed out. */
const change = authedProcedure.input(changePasswordSchema).handler(async ({ input, context }) => {
  personOnly(context);
  const { userId } = context.session;
  if (!(await hasPassword(userId))) throw new ORPCError("BAD_REQUEST", { message: "This account has no password yet. Set one instead." });
  // The attempt is counted before the password is checked, so calls sent at once each see the ones
  // before them; a right password clears the count.
  await countWrongPassword(userId);
  if ((await wrongPasswordsSoFar(userId)) > MAX_WRONG_PASSWORDS) throw new ORPCError("TOO_MANY_REQUESTS", { message: "Too many wrong passwords. Try again in 15 minutes." });
  await codeIfEnrolled(userId, input.code, context.headers);
  try {
    await auth.api.changePassword({
      // Not better-auth's `revokeOtherSessions`: it deletes this session too, and the new cookie it
      // sets would not reach the browser through this call.
      body: { currentPassword: input.currentPassword, newPassword: input.newPassword },
      headers: context.headers,
    });
  } catch (error) {
    const code = (error as { body?: { code?: string } })?.body?.code;
    if (code === "INVALID_PASSWORD") {
      throw new ORPCError("BAD_REQUEST", { message: "Your current password isn’t right." });
    }
    throw new ORPCError("BAD_REQUEST", { message: "Couldn’t change the password. Try again.", cause: error });
  }
  await db.delete(verification).where(eq(verification.identifier, attemptsKey(userId)));
  const current = await auth.api.getSession({ headers: context.headers, query: { disableCookieCache: true } });
  await db
    .delete(session)
    .where(current?.session.id ? and(eq(session.userId, userId), ne(session.id, current.session.id)) : eq(session.userId, userId));
  await recordPasswordChange(userId, "changed");
  await notifyPasswordChanged(userId, "changed");
  return { ok: true as const };
});

/** Set a password on an account that has none (it signed up with a link, Google or GitHub). */
const set = authedProcedure.input(setPasswordSchema).handler(async ({ input, context }) => {
  personOnly(context);
  const { userId } = context.session;
  if (await hasPassword(userId)) throw new ORPCError("BAD_REQUEST", { message: "This account has a password already. Change it instead." });
  await codeIfEnrolled(userId, input.code, context.headers);
  try {
    await auth.api.setPassword({ body: { newPassword: input.newPassword }, headers: context.headers });
  } catch (error) {
    throw new ORPCError("BAD_REQUEST", { message: "Couldn’t set the password. Try again.", cause: error });
  }
  await recordPasswordChange(userId, "set");
  await notifyPasswordChanged(userId, "set");
  return { ok: true as const };
});

export const passwordRouter = { change, set };
