import "server-only";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";
import { and, eq, like, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { account, apikey, passkey, session, twoFactor, user, verification } from "@/lib/db/schema/auth";

/**
 * A request that passed its check just before an account's ways in were removed, and writes just
 * after (`lib/auth.unconfirmed-account.ts`, and a password reset).
 *
 * The removal deletes the sessions, the password and the passkeys in one transaction, holding the
 * account's row. A password sign-in that read the old password before that commit, spent its time
 * hashing, and inserts its session after it would otherwise keep a session on an account that is now
 * someone else's (or whose password was just reset). A passkey being registered, an API key being made
 * or two-factor being turned on with a session that was about to end are the same shape.
 *
 * Each such write waits on the account's row while the removal holds it (its foreign key), so after
 * the write either the removal saw it, or the removal had committed and this check sees that:
 * - `/sign-in/email`: the password row read again after the session was made. Gone, or a different
 *   hash than before the request: the session is deleted and the answer is 401.
 * - `/passkey/verify-registration`, `/api-key/create`, `/two-factor/enable`, `/two-factor/verify-totp`
 *   with a session: the caller's session row must still exist after the write (finishing two-factor
 *   enrolment replaces it, so there only the next point counts), and no removal or reset may have run
 *   during the request (a per-account count both raise, `endedWaysIn`). Otherwise the write is undone
 *   and the answer is 401.
 */

const GENERATION_PREFIX = "cc-ways-in-generation:";

/** Never expires: better-auth deletes expired verification rows, and the count must not drop to 0. */
const NEVER = new Date("9999-12-31T00:00:00Z");

/**
 * Raise the account's count of removals and resets. Call as the last statement of a transaction that
 * holds the account's row (`FOR UPDATE`): one row per account, and its time as close to the commit as
 * the database can make it. The time is the database's (`clock_timestamp()`), as is the one the
 * sign-ins compare it with, so no two servers' clocks are compared.
 */
export async function endedWaysIn(tx: Pick<typeof db, "update" | "insert">, userId: string): Promise<void> {
  const key = GENERATION_PREFIX + userId;
  const raised = await tx
    .update(verification)
    .set({ value: sql`(coalesce(nullif(${verification.value}, ''), '0')::int + 1)::text`, updatedAt: sql`clock_timestamp()`, expiresAt: NEVER })
    .where(eq(verification.identifier, key))
    .returning({ id: verification.id });
  if (raised.length === 0) {
    await tx.insert(verification).values({ id: cuid(), identifier: key, value: "1", createdAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`, expiresAt: NEVER });
  }
}

/** The database's time now. */
async function databaseNow(): Promise<Date> {
  const result = (await db.execute(sql`select clock_timestamp() as "now"`)) as unknown as { rows?: { now: Date | string }[] } | { now: Date | string }[];
  const rows = Array.isArray(result) ? result : (result.rows ?? []);
  return new Date(rows[0]!.now);
}

async function generationOf(userId: string): Promise<string> {
  const row = await db.query.verification.findFirst({ where: eq(verification.identifier, GENERATION_PREFIX + userId), columns: { value: true } });
  return row?.value ?? "0";
}

/** When the account's ways in were last removed or reset, if ever. */
async function lastEndedAt(userId: string): Promise<Date | null> {
  const row = await db.query.verification.findFirst({ where: eq(verification.identifier, GENERATION_PREFIX + userId), columns: { updatedAt: true } });
  return row?.updatedAt ?? null;
}

async function passwordHashOf(userId: string): Promise<string | null> {
  const row = await db.query.account.findFirst({ where: and(eq(account.userId, userId), eq(account.providerId, "credential")), columns: { password: true } });
  return row?.password ?? null;
}

type AuthMiddlewareContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/** What the before hook saw, for the after hook of the same request. */
type Seen = { userId: string; hash?: string | null; sessionId?: string; generation: string; twoFactorWasOn?: boolean };
const seen = new WeakMap<Request, Seen>();

const SESSION_WRITES = new Set(["/passkey/verify-registration", "/api-key/create", "/two-factor/enable", "/two-factor/verify-totp"]);

/**
 * Sign-ins that do not know whose account it is until they ran: a passkey, finishing the second
 * factor (with no session; with one it is enrolment, above), Google or GitHub. The session they make
 * is refused when the account's ways in were removed or reset after the request started. Not the
 * email link or the confirmation link: those are the owner's own, and their removal runs inside them.
 */
const OTHER_SIGN_INS = new Set(["/passkey/verify-authentication", "/two-factor/verify-totp", "/two-factor/verify-backup-code", "/two-factor/verify-otp", "/callback/:id"]);
const startedAt = new WeakMap<Request, Date>();
/** Finishing two-factor enrolment deletes the caller's session and makes a new one. */
const REPLACES_SESSION = new Set(["/two-factor/verify-totp"]);

async function callerSession(ctx: AuthMiddlewareContext): Promise<{ id: string; userId: string } | null> {
  try {
    const token = await ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret);
    if (!token) return null;
    const found = await ctx.context.internalAdapter.findSession(token);
    return found ? { id: found.session.id, userId: found.session.userId } : null;
  } catch {
    return null;
  }
}

/**
 * For tests only, never set outside them. `beforeSessionInsert` runs after a sign-in's password check
 * and before its session is written (`session.create.before` in `lib/auth.ts`), where a test holds it
 * while a removal commits. `beforeRecheck` runs in the after hook, just before the check.
 */
export const inFlightTestHooks: {
  beforeSessionInsert?: (userId: string) => Promise<void>;
  beforeRecheck?: (path: string, userId: string) => Promise<void>;
} = {};

function refuse(ctx: AuthMiddlewareContext): never {
  deleteSessionCookie(ctx);
  throw new APIError("UNAUTHORIZED", { message: "Your session ended. Sign in again." });
}

export function inFlightRecheck(): BetterAuthPlugin {
  return {
    id: "in-flight-recheck",
    hooks: {
      before: [
        {
          matcher: (context) => !!context.path && OTHER_SIGN_INS.has(context.path),
          handler: createAuthMiddleware(async (ctx) => {
            if (ctx.request) startedAt.set(ctx.request, await databaseNow());
          }),
        },
        {
          matcher: (context) => context.path === "/sign-in/email",
          handler: createAuthMiddleware(async (ctx) => {
            if (!ctx.request) return;
            const email = (ctx.body as { email?: unknown } | undefined)?.email;
            if (typeof email !== "string") return;
            const row = await db.query.user.findFirst({ where: eq(user.email, email.toLowerCase()), columns: { id: true } });
            if (!row) return;
            seen.set(ctx.request, { userId: row.id, hash: await passwordHashOf(row.id), generation: await generationOf(row.id) });
          }),
        },
        {
          matcher: (context) => !!context.path && SESSION_WRITES.has(context.path),
          handler: createAuthMiddleware(async (ctx) => {
            if (!ctx.request) return;
            const caller = await callerSession(ctx);
            if (!caller) return; // Not signed in: the endpoint refuses, or it is a sign-in's challenge.
            const before = await db.query.user.findFirst({ where: eq(user.id, caller.userId), columns: { twoFactorEnabled: true } });
            seen.set(ctx.request, { userId: caller.userId, sessionId: caller.id, generation: await generationOf(caller.userId), twoFactorWasOn: !!before?.twoFactorEnabled });
          }),
        },
      ],
      after: [
        {
          matcher: (context) => !!context.path && OTHER_SIGN_INS.has(context.path),
          handler: createAuthMiddleware(async (ctx) => {
            const started = ctx.request ? startedAt.get(ctx.request) : undefined;
            const created = ctx.context.newSession;
            if (started === undefined || !created) return;
            // Enrolment with a session is the other hook's.
            if (ctx.request && seen.get(ctx.request)?.sessionId) return;
            if (inFlightTestHooks.beforeRecheck) await inFlightTestHooks.beforeRecheck(ctx.path!, created.user.id);
            const ended = await lastEndedAt(created.user.id);
            if (!ended || ended.getTime() < started.getTime()) return;
            await ctx.context.internalAdapter.deleteSession(created.session.token);
            ctx.context.setNewSession(null);
            // A device this sign-in was told to trust goes with it (`trustDevice` on the second factor).
            await db.delete(verification).where(and(like(verification.identifier, "trust-device-%"), eq(verification.value, created.user.id)));
            const trust = ctx.context.createAuthCookie("trust_device");
            ctx.setCookie(trust.name, "", { ...trust.attributes, maxAge: 0 });
            refuse(ctx);
          }),
        },
        {
          matcher: (context) => context.path === "/sign-in/email",
          handler: createAuthMiddleware(async (ctx) => {
            const before = ctx.request ? seen.get(ctx.request) : undefined;
            const created = ctx.context.newSession;
            if (!before || !created || created.user.id !== before.userId) return;
            if (inFlightTestHooks.beforeRecheck) await inFlightTestHooks.beforeRecheck(ctx.path!, before.userId);
            const hash = await passwordHashOf(before.userId);
            if (hash && hash === before.hash && (await generationOf(before.userId)) === before.generation) return;
            // The password was removed or changed while this sign-in hashed the old one.
            await ctx.context.internalAdapter.deleteSession(created.session.token);
            ctx.context.setNewSession(null);
            refuse(ctx);
          }),
        },
        {
          matcher: (context) => !!context.path && SESSION_WRITES.has(context.path),
          handler: createAuthMiddleware(async (ctx) => {
            const before = ctx.request ? seen.get(ctx.request) : undefined;
            if (!before?.sessionId) return;
            const returned = ctx.context.returned;
            if (returned instanceof Error) return; // Nothing was written.
            if (inFlightTestHooks.beforeRecheck) await inFlightTestHooks.beforeRecheck(ctx.path!, before.userId);
            const stillThere =
              REPLACES_SESSION.has(ctx.path!) || !!(await db.query.session.findFirst({ where: eq(session.id, before.sessionId), columns: { id: true } }));
            if (stillThere && (await generationOf(before.userId)) === before.generation) return;
            await undo(ctx, before, returned);
            const created = ctx.context.newSession;
            if (created) {
              await ctx.context.internalAdapter.deleteSession(created.session.token);
              ctx.context.setNewSession(null);
            }
            refuse(ctx);
          }),
        },
      ],
    },
  };
}

/**
 * Take back what this request wrote: the passkey, the API key, or the two-factor it set up. Only what
 * it turned on: `/two-factor/verify-totp` with a session also just checks a code for an account that
 * has two-factor on already, and `/two-factor/enable` writes an unverified row next to nothing else.
 */
async function undo(ctx: AuthMiddlewareContext, before: Seen, returned: unknown): Promise<void> {
  const userId = before.userId;
  const id = (returned as { id?: unknown } | null)?.id;
  if (ctx.path === "/passkey/verify-registration" && typeof id === "string") {
    await db.delete(passkey).where(and(eq(passkey.id, id), eq(passkey.userId, userId)));
  } else if (ctx.path === "/api-key/create" && typeof id === "string") {
    await db.delete(apikey).where(and(eq(apikey.id, id), eq(apikey.referenceId, userId)));
  } else if (ctx.path === "/two-factor/enable") {
    await db.delete(twoFactor).where(and(eq(twoFactor.userId, userId), eq(twoFactor.verified, false)));
  } else if (ctx.path === "/two-factor/verify-totp" && !before.twoFactorWasOn) {
    await db.delete(twoFactor).where(eq(twoFactor.userId, userId));
    await db.update(user).set({ twoFactorEnabled: false }).where(eq(user.id, userId));
  }
}
