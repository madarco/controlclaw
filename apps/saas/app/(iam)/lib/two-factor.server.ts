import "server-only";
import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { account, member, organization, passkey, session, twoFactor, user } from "@/lib/db/schema/auth";
import { emit } from "@/lib/events";
import { event } from "@/lib/db/schema/events";
import { auth, notifyTwoFactorChanged } from "@/lib/auth";
import { hasPermission, toMemberRole, type MemberRole } from "@/lib/permissions";
import { hasSecondFactor } from "./two-factor-gate";
import type { BackupCodeCount, MemberTwoFactorStatus, SecurityOverview, SecurityPasskey } from "./two-factor.schema";

/**
 * Settings → Security, server side: what the page reads, the organization-wide requirement, and
 * clearing somebody's second factor when they have lost it.
 *
 * Turning two-factor on and off is *not* here — that is Better Auth's own `/two-factor/*`
 * endpoints, called straight from the browser, because only they hold the secret and the backup
 * codes. What this file adds is everything around them that is ours: who has it on, whether the
 * organization insists on it, and the record of both.
 */

export class TwoFactorPolicyError extends Error {
  constructor(
    message: string,
    readonly code: "forbidden" | "not_found" | "owner_needs_it_first",
  ) {
    super(message);
    this.name = "TwoFactorPolicyError";
  }
}

/**
 * How many unused backup codes are left.
 *
 * The stored payload is a Better Auth ciphertext, so it is the plugin that decrypts it —
 * `viewBackupCodes` is server-only for that reason, and the codes themselves never leave this
 * function. Only the count goes to the page: showing the codes again on an ordinary page load
 * would undo the point of showing them once.
 *
 * "no row" and "the row would not decrypt" are different answers on purpose. The second one must
 * not be shown as "you have none": the codes may be perfectly good and merely uncountable here, and
 * the day somebody reads that line is the day they have lost their phone.
 */
export async function countBackupCodes(userId: string): Promise<BackupCodeCount> {
  const row = await db.query.twoFactor.findFirst({
    where: eq(twoFactor.userId, userId),
    columns: { id: true },
  });
  if (!row) return { state: "none" };
  try {
    const result = (await auth.api.viewBackupCodes({ body: { userId } })) as { backupCodes?: unknown };
    if (!Array.isArray(result?.backupCodes)) return { state: "unreadable" };
    return { state: "counted", remaining: result.backupCodes.length };
  } catch (error) {
    // Never fail the whole settings page over it, but do not pretend to know either.
    console.error("Could not read the backup codes", { userId, error });
    return { state: "unreadable" };
  }
}

/** Everything Settings → Security renders, in as few queries as it takes. */
export async function getSecurityOverview(input: {
  userId: string;
  organizationId: string;
  role: MemberRole;
}): Promise<SecurityOverview> {
  const [me, org, credential, keys, members] = await Promise.all([
    db.query.user.findFirst({ where: eq(user.id, input.userId), columns: { twoFactorEnabled: true } }),
    db.query.organization.findFirst({
      where: eq(organization.id, input.organizationId),
      columns: { requireTwoFactor: true },
    }),
    // A credential account is how "does this person have a password" is answered; magic-link-only
    // accounts have none, and the page must not ask them for one.
    db.query.account.findFirst({
      where: and(eq(account.userId, input.userId), eq(account.providerId, "credential")),
      columns: { password: true },
    }),
    db
      .select({
        id: passkey.id,
        name: passkey.name,
        createdAt: passkey.createdAt,
        deviceType: passkey.deviceType,
        backedUp: passkey.backedUp,
        aaguid: passkey.aaguid,
      })
      .from(passkey)
      .where(eq(passkey.userId, input.userId))
      .orderBy(passkey.createdAt),
    listMemberTwoFactorStatus(input.organizationId),
  ]);

  const backupCodes = await countBackupCodes(input.userId);

  return {
    twoFactorEnabled: Boolean(me?.twoFactorEnabled),
    hasPassword: Boolean(credential?.password),
    backupCodes,
    passkeys: keys.map(
      (k): SecurityPasskey => ({
        id: k.id,
        name: k.name,
        createdAt: k.createdAt ?? new Date(),
        deviceType: k.deviceType,
        backedUp: k.backedUp,
        aaguid: k.aaguid,
      }),
    ),
    organization: {
      requireTwoFactor: Boolean(org?.requireTwoFactor),
      canManageRequirement: hasPermission(input.role, "manageOrganization"),
      members,
    },
  };
}

/**
 * Who in this organization has a second factor. One query with the passkey count folded in, rather
 * than a count per member: an organization can hold fifty of them.
 */
export async function listMemberTwoFactorStatus(organizationId: string): Promise<MemberTwoFactorStatus[]> {
  const rows = await db
    .select({
      userId: user.id,
      name: user.name,
      email: user.email,
      role: member.role,
      twoFactorEnabled: user.twoFactorEnabled,
      passkeyCount: sql<number>`(select count(*) from ${passkey} where ${passkey.userId} = ${user.id})`.mapWith(Number),
    })
    .from(member)
    .innerJoin(user, eq(member.userId, user.id))
    .where(eq(member.organizationId, organizationId))
    .orderBy(user.email);

  return rows.map((r) => ({
    userId: r.userId,
    name: r.name,
    email: r.email,
    role: r.role,
    twoFactorEnabled: Boolean(r.twoFactorEnabled),
    passkeyCount: r.passkeyCount,
    // The requirement accepts either, so the list has to report either (see `two-factor-gate.ts`).
    hasSecondFactor: Boolean(r.twoFactorEnabled) || r.passkeyCount > 0,
  }));
}

/**
 * Turn the organization-wide requirement on or off.
 *
 * An owner must have two-factor on themselves before they can require it of everyone else. Without
 * that check the first thing the switch does is lock the person who flipped it out of the console
 * they flipped it in — they would be sent to set it up with no way to change their mind.
 */
export async function setOrganizationTwoFactorRequirement(input: {
  organizationId: string;
  actorUserId: string;
  role: MemberRole;
  required: boolean;
}): Promise<{ required: boolean; changed: boolean }> {
  if (!hasPermission(input.role, "manageOrganization")) {
    throw new TwoFactorPolicyError("Only owners can change this", "forbidden");
  }

  const current = await db.query.organization.findFirst({
    where: eq(organization.id, input.organizationId),
    columns: { requireTwoFactor: true },
  });
  if (!current) throw new TwoFactorPolicyError("Organization not found", "not_found");
  if (current.requireTwoFactor === input.required) return { required: input.required, changed: false };

  if (input.required) {
    /**
     * The same test the gate applies, not a narrower one. The gate accepts a passkey; if this asked
     * for an authenticator app specifically, an owner whose second factor is a hardware key — the
     * stronger thing — would be refused permission to require of others what they already have.
     */
    if (!(await hasSecondFactor(input.actorUserId))) {
      throw new TwoFactorPolicyError(
        "Set up a second step for your own account first. Otherwise this would lock you out.",
        "owner_needs_it_first",
      );
    }
  }

  await db
    .update(organization)
    .set({ requireTwoFactor: input.required })
    .where(eq(organization.id, input.organizationId));

  await emit({
    type: input.required ? "iam.two_factor.required" : "iam.two_factor.not_required",
    organizationId: input.organizationId,
    actorUserId: input.actorUserId,
    payload: { required: input.required },
  });

  return { required: input.required, changed: true };
}

/**
 * Clear somebody's second factor: delete the `two_factor` row and put the flag back down, so their
 * old authenticator app and every backup code stop working at once.
 *
 * Passkeys are deliberately left alone. They are a separate credential the person still holds, and
 * a lost phone is not a reason to throw away the hardware key in their pocket.
 *
 * Used by the admin panel. Returns false when there was nothing to clear, so a caller can tell a
 * no-op from a reset instead of logging one that did not happen.
 */
export async function clearTwoFactor(userId: string): Promise<boolean> {
  const target = await db.query.user.findFirst({
    where: eq(user.id, userId),
    columns: { twoFactorEnabled: true },
  });
  if (!target) throw new TwoFactorPolicyError("User not found", "not_found");

  const deleted = await db.delete(twoFactor).where(eq(twoFactor.userId, userId)).returning({ id: twoFactor.id });
  const hadFlag = Boolean(target.twoFactorEnabled);
  if (hadFlag) {
    await db.update(user).set({ twoFactorEnabled: false }).where(eq(user.id, userId));
  }

  const changed = hadFlag || deleted.length > 0;
  if (changed) {
    /**
     * End every session this account has open — but only when something was actually cleared. A
     * reset is asked for when somebody has lost control of their second factor, and sometimes
     * because they lost control of the whole account, so leaving the sessions up would hand the
     * protection straight back. Doing it on a no-op would sign somebody out while the operator is
     * told there was nothing to do.
     */
    await db.delete(session).where(eq(session.userId, userId));
    await notifyTwoFactorChanged(userId, "reset", { byOperator: true });
  }
  return changed;
}

/**
 * How many consecutive wrong codes an account may give before it is locked, and for how long. The
 * same numbers the plugin uses for sign-in (`accountLockout` in `lib/auth.ts`), because this is the
 * same budget: a code is a code, whether it is being asked for to let somebody in or to let them
 * take the lock off.
 */
const MAX_FAILED_CODES = 10;
const LOCKOUT_MS = 15 * 60 * 1000;

export class TwoFactorCodeError extends Error {
  constructor(
    message: string,
    readonly code: "invalid" | "locked" | "not_enrolled",
  ) {
    super(message);
    this.name = "TwoFactorCodeError";
  }
}

/**
 * Check a current authenticator code for a signed-in user, with a rate limit of our own.
 *
 * The rate limit is the point. Better Auth only counts failures and applies its lockout when the
 * verification is a *sign-in* — `isSignIn = !session.session` in the plugin — so a call made with a
 * live session, which is exactly what asking for a code before a dangerous change looks like, is
 * not throttled by it at all. Without this, somebody holding a stolen session cookie could work
 * through six digits at their leisure and undo the very protection the code is guarding.
 *
 * It writes to the plugin's own `failed_verification_count` and `locked_until` columns, so a run of
 * wrong codes here and a run of wrong codes at sign-in share one budget rather than each getting
 * their own.
 */
export async function requireCurrentCode(input: { userId: string; code: string; headers: Headers }): Promise<void> {
  const row = await db.query.twoFactor.findFirst({
    where: eq(twoFactor.userId, input.userId),
    columns: { id: true, failedVerificationCount: true, lockedUntil: true },
  });
  if (!row) throw new TwoFactorCodeError("This account has no authenticator app set up.", "not_enrolled");

  if (row.lockedUntil && row.lockedUntil.getTime() > Date.now()) {
    throw new TwoFactorCodeError("Too many wrong codes. Try again in a few minutes.", "locked");
  }

  /**
   * A lock that has run out clears the count with it. Without this the counter stays at its ceiling
   * for ever, so the first typo after the fifteen minutes are up takes it to eleven and re-locks —
   * and again, and again. Better Auth clears it the same way when it lets a sign-in through.
   */
  if (row.lockedUntil) {
    await db
      .update(twoFactor)
      .set({ failedVerificationCount: 0, lockedUntil: null })
      .where(and(eq(twoFactor.id, row.id), lte(twoFactor.lockedUntil, new Date())));
    row.failedVerificationCount = 0;
  }

  let ok = false;
  try {
    await auth.api.verifyTOTP({ body: { code: input.code }, headers: input.headers });
    ok = true;
  } catch {
    ok = false;
  }

  if (!ok) {
    /**
     * Incremented in the database, not read-modify-written here. Ten wrong codes fired at once
     * would otherwise each read the same count, each write that count plus one, and the threshold
     * would never be reached — and racing it is the only way this rate limit can be attacked, so it
     * is the case that has to hold. Better Auth writes these columns atomically for the same reason.
     */
    const [updated] = await db
      .update(twoFactor)
      .set({ failedVerificationCount: sql`coalesce(${twoFactor.failedVerificationCount}, 0) + 1` })
      .where(eq(twoFactor.id, row.id))
      .returning({ failures: twoFactor.failedVerificationCount });

    if ((updated?.failures ?? 0) >= MAX_FAILED_CODES) {
      await db
        .update(twoFactor)
        .set({ lockedUntil: new Date(Date.now() + LOCKOUT_MS) })
        .where(and(eq(twoFactor.id, row.id), gte(twoFactor.failedVerificationCount, MAX_FAILED_CODES)));
    }
    throw new TwoFactorCodeError("That code did not match. Try the next one your app shows.", "invalid");
  }

  // Only consecutive failures count, so a success clears the slate — same as the plugin does.
  if ((row.failedVerificationCount ?? 0) !== 0 || row.lockedUntil) {
    await db
      .update(twoFactor)
      .set({ failedVerificationCount: 0, lockedUntil: null })
      .where(eq(twoFactor.id, row.id));
  }
}

/** Whether this account really has an authenticator app set up. */
export async function hasTwoFactorEnabled(userId: string): Promise<boolean> {
  const row = await db.query.user.findFirst({ where: eq(user.id, userId), columns: { twoFactorEnabled: true } });
  return Boolean(row?.twoFactorEnabled);
}

/** Whether this organization insists on a second factor. */
export async function organizationRequiresTwoFactor(organizationId: string): Promise<boolean> {
  const org = await db.query.organization.findFirst({
    where: eq(organization.id, organizationId),
    columns: { requireTwoFactor: true },
  });
  return Boolean(org?.requireTwoFactor);
}

/**
 * Whether an "two-factor turned on" row was already written for this account in the last hour.
 *
 * The browser reports its own enrolment, so this is what stops a session turning one notification
 * into a flood: the row is the record of a change, and a change that was already recorded is not a
 * new one.
 */
export async function recentlyRecordedTwoFactorEnabled(userId: string): Promise<boolean> {
  const [latest] = await db
    .select({ type: event.type })
    .from(event)
    .where(
      and(
        eq(event.actorUserId, userId),
        inArray(event.type, ["iam.two_factor.enabled", "iam.two_factor.disabled"]),
        gte(event.createdAt, new Date(Date.now() - 60 * 60 * 1000)),
      ),
    )
    .orderBy(desc(event.createdAt))
    .limit(1);

  /**
   * Keyed on the *last* thing that happened, not merely on "was one written recently". Somebody who
   * turns two-factor off and straight back on has genuinely turned it on again, and must get the
   * email — that email is how a person finds out about a change they did not make.
   */
  return latest?.type === "iam.two_factor.enabled";
}

/** The role a user holds in one organization, or null when they are not in it. */
export async function roleInOrganization(userId: string, organizationId: string): Promise<MemberRole | null> {
  const row = await db.query.member.findFirst({
    where: and(eq(member.userId, userId), eq(member.organizationId, organizationId)),
    columns: { role: true },
  });
  return row ? toMemberRole(row.role) : null;
}
