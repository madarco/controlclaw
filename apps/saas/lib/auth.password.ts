import "server-only";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { after } from "next/server";
import { and, count, eq, gt, sql } from "drizzle-orm";
import { banActive } from "./user-ban.server";
import { signInBlockedBySuspension } from "./org-suspension.server";
import { db, cuid } from "@/lib/db";
import { member, user, verification } from "@/lib/db/schema/auth";
import { emit } from "@/lib/events";
import { sendEmail } from "./email";
import { consoleBaseUrl } from "./auth.cookies";
import { ResetPasswordTemplate } from "./emails/reset-password";
import { PasswordChangedTemplate, type PasswordChange } from "./emails/password-changed";
import { consoleBrowserBase } from "./console-browser";

/**
 * Passwords: the reset email, the notice after a change, and keeping the change itself off the
 * browser (docs/features/sign-in.md, "Passwords").
 */

/** At most one reset email per account in this time. */
const RESET_EMAIL_INTERVAL_MS = 60_000;
const RESET_SENT_PREFIX = "cc-reset-sent:";

/** How long the reset link works. */
export const RESET_PASSWORD_LINK_SECONDS = 60 * 60;

/**
 * Send the reset email after the response. better-auth answers the same words whether the address
 * has an account or not; awaiting the email only for one that has would let the response time say
 * which. Outside a request (tests, scripts) it is sent before returning.
 */
export async function sendResetPasswordEmail(userId: string, email: string, url: string): Promise<void> {
  const send = async () => {
    try {
      // Not for a banned account, nor one whose every organization is suspended: the same refusal as
      // an email link, but silent and after the response, so nothing about the answer changes.
      const row = await db.query.user.findFirst({ where: eq(user.id, userId), columns: { banned: true, banExpires: true } });
      if (!row || banActive(row) || (await signInBlockedBySuspension(userId))) return;
      // One email a minute per account, counted by emails sent, not by links made: better-auth makes a
      // link for every request, so counting those would let anyone who keeps asking stop every email.
      // So whoever keeps asking, the inbox always holds a link from the last minute or two. The slot is
      // taken under a lock, so requests sent at once send one email, and given back if the send fails.
      const key = `${RESET_SENT_PREFIX}${userId}`;
      const slot = await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
        const [recent] = await tx
          .select({ n: count() })
          .from(verification)
          .where(and(eq(verification.identifier, key), gt(verification.expiresAt, new Date())));
        if ((recent?.n ?? 0) > 0) return null;
        await tx.delete(verification).where(eq(verification.identifier, key));
        const id = cuid();
        await tx.insert(verification).values({ id, identifier: key, value: "1", expiresAt: new Date(Date.now() + RESET_EMAIL_INTERVAL_MS) });
        return id;
      });
      if (!slot) return;
      try {
        await sendEmail(email, "Set a new password for ControlClaw", ResetPasswordTemplate({ link: url }));
      } catch (error) {
        await db.delete(verification).where(eq(verification.id, slot));
        throw error;
      }
    } catch (error) {
      console.error("Failed to send the password reset email", error);
    }
  };
  try {
    after(send);
  } catch {
    await send();
  }
}

/**
 * `iam.password.changed` on the Activity of every organization the person is in. Never fails the
 * change it describes.
 */
export async function recordPasswordChange(userId: string, change: PasswordChange): Promise<void> {
  try {
    const memberships = await db.select({ organizationId: member.organizationId }).from(member).where(eq(member.userId, userId));
    for (const m of memberships) await emit({ type: "iam.password.changed", organizationId: m.organizationId, actorUserId: userId, payload: { change } });
  } catch (error) {
    console.error("[password] could not record the change", { change, error });
  }
}

/** Tell the account holder their password changed. Never fails the change it describes. */
export async function notifyPasswordChanged(userId: string, change: PasswordChange): Promise<void> {
  try {
    const row = await db.query.user.findFirst({ where: eq(user.id, userId), columns: { email: true, name: true } });
    if (!row) return;
    const subject =
      change === "set" ? "A password was set on your ControlClaw account" : change === "reset" ? "Your ControlClaw password was reset" : "Your ControlClaw password was changed";
    await sendEmail(
      row.email,
      subject,
      PasswordChangedTemplate({ name: row.name ?? "", change, link: `${consoleBrowserBase(consoleBaseUrl() || "https://controlclaw.com")}/settings/security` }),
    );
  } catch (error) {
    console.error("Failed to send the password change notice", { change, error });
  }
}

/**
 * `/change-password` only through Settings → Security (`(iam)/lib/password.rpc.ts`), which asks for a
 * current code when the account has two-factor on, signs out the other devices and sends the notice.
 * better-auth checks only the old password there. `/set-password` is server-only in better-auth.
 */
export function passwordChangesServerOnly(): BetterAuthPlugin {
  return {
    id: "password-changes-server-only",
    hooks: {
      before: [
        {
          matcher: (context) => context.path === "/change-password",
          handler: createAuthMiddleware(async (ctx) => {
            if (!ctx.request) return;
            throw new APIError("FORBIDDEN", { message: "Change your password in Settings, Security.", code: "PASSWORD_CHANGE_NOT_DIRECT" });
          }),
        },
      ],
    },
  };
}
