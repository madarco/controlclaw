import "server-only";
import { SIGNUP_CLOSED_MESSAGE } from "@/lib/self-hosted/words";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, count, eq, gt, gte, isNull, lt, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { user } from "@/lib/db/schema/auth";
import { signupRequest, type SignupRequest } from "@/lib/db/schema/signup-request";
import { consoleBaseUrl } from "@/lib/auth.cookies";
import { sendEmail } from "@/lib/email";
import { isProductionRuntime, isSelfHosted } from "@/lib/runtime-env";
import { SignupRequestTemplate } from "@/lib/emails/signup-request";
import { recordSignupStep } from "@/lib/admin/server";
import { clientIp, hashIp } from "@/lib/client-ip";
import {
  SIGNUP_REQUEST_LIMITS,
  SIGNUP_REQUEST_TTL_MS,
  signupRequestNext,
  type SignupRequestCreated,
  type SignupRequestInput,
  type SignupRequestRefusal,
  type SignupRequestState,
} from "./signup-request.schema";

/**
 * Sign-up requests (`docs/features/sign-up.md`): an agent asks for an account for a person, or a
 * person whose browser the sign-up check flagged is sent a link. The row holds who and when; the
 * account is created only when a person presses Create my account on the request's page, through the
 * same sign-up check as everyone else (`lib/auth.human-check.ts`).
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function base(): string {
  return consoleBaseUrl() || process.env.NEXT_PUBLIC_APP_URL || "https://controlclaw.com";
}

export function signupRequestPath(id: string, secret?: string): string {
  return `/onboarding/request/${id}${secret ? `?k=${secret}` : ""}`;
}

export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function secretMatches(secret: string, expectedHash: string): boolean {
  const a = Buffer.from(hashSecret(secret), "hex");
  const b = Buffer.from(expectedHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

async function within(column: typeof signupRequest.email | typeof signupRequest.ipHash, value: string, limits: readonly { windowMs: number; max: number }[], now: Date) {
  for (const { windowMs, max } of limits) {
    const [row] = await db
      .select({ n: count() })
      .from(signupRequest)
      .where(and(eq(column, value), gte(signupRequest.createdAt, new Date(now.getTime() - windowMs))));
    if ((row?.n ?? 0) >= max) return false;
  }
  return true;
}

/**
 * Start a sign-up for `input.email`. Creates the request row and emails the link with its secret;
 * the caller gets the link without it. The answer is the same whether or not the address already
 * has an account (that email says "sign in instead"), so the endpoint cannot be used to find out
 * who has one.
 */
export async function createSignupRequest(
  input: SignupRequestInput & { source: "agent" | "self"; headers: Headers },
  now = new Date(),
): Promise<SignupRequestCreated | SignupRequestRefusal> {
  // A self-hosted console creates accounts by invitation only (docs/features/self-hosted.md).
  if (isSelfHosted()) return { ok: false, error: "closed", message: SIGNUP_CLOSED_MESSAGE };
  const email = input.email.trim().toLowerCase();
  const ip = clientIp(input.headers);
  const ipHash = ip ? hashIp(ip, "signup") : null;

  const rateLimited: SignupRequestRefusal = {
    ok: false,
    error: "rate_limited",
    message: "Too many sign-up requests. Try again later.",
  };
  const [ipOk, emailOk] = await Promise.all([
    ipHash ? within(signupRequest.ipHash, ipHash, SIGNUP_REQUEST_LIMITS.ip, now) : true,
    within(signupRequest.email, email, SIGNUP_REQUEST_LIMITS.email, now),
  ]);
  if (!ipOk || !emailOk) return rateLimited;

  const id = randomBytes(18).toString("base64url");
  const secret = randomBytes(24).toString("base64url");
  const expiresAt = new Date(now.getTime() + SIGNUP_REQUEST_TTL_MS);
  const requestedBy = input.requestedBy?.trim() || null;

  await db.insert(signupRequest).values({
    id,
    secretHash: hashSecret(secret),
    email,
    name: input.name.trim(),
    source: input.source,
    requestedBy,
    ipHash,
    createdAt: now,
    expiresAt,
  });
  // The funnel: an agent's request starts a journey of its own (no cookie), a flagged person's joins theirs.
  await recordSignupStep("email_link_sent", { headers: input.headers, detail: { requestId: id, source: input.source } });
  // Nothing looks further back than a day: the limits above and the status of a request.
  await db.delete(signupRequest).where(lt(signupRequest.createdAt, new Date(now.getTime() - 2 * DAY_MS)));

  const existing = await db.query.user.findFirst({ where: eq(user.email, email), columns: { id: true } });
  const emailedLink = existing
    ? `${base()}/login?email=${encodeURIComponent(email)}`
    : `${base()}${signupRequestPath(id, secret)}`;
  if (!isProductionRuntime()) console.log("Sign-up request link", emailedLink);
  try {
    await sendEmail(
      email,
      existing
        ? "You already have a ControlClaw account"
        : input.source === "agent"
          ? "An agent asked to create a ControlClaw account for you"
          : "Finish creating your ControlClaw account",
      SignupRequestTemplate({ link: emailedLink, source: input.source, requestedBy, existingAccount: Boolean(existing) }),
    );
  } catch (error) {
    console.error("Failed to send the sign-up request email", error);
  }

  return {
    ok: true,
    id,
    link: `${base()}${signupRequestPath(id)}`,
    expiresAt: expiresAt.toISOString(),
    next: signupRequestNext(base()),
  };
}

/** The request the page at `/onboarding/request/<id>` shows, or null when there is none. */
export async function findSignupRequest(id: string): Promise<SignupRequest | null> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return null;
  const row = await db.query.signupRequest.findFirst({ where: eq(signupRequest.id, id) });
  return row ?? null;
}

export function signupRequestState(row: Pick<SignupRequest, "usedAt" | "expiresAt">, now = new Date()): SignupRequestState {
  if (row.usedAt) return "completed";
  return row.expiresAt.getTime() <= now.getTime() ? "expired" : "pending";
}

/** Whether `secret` is the one that went to this request's inbox. */
export function hasEmailProof(row: Pick<SignupRequest, "secretHash">, secret: string | null | undefined): boolean {
  return Boolean(secret) && secretMatches(secret!, row.secretHash);
}

/**
 * Use up a request for a sign-up to `email`. Atomic: of two calls with the same request, one wins.
 * Returns whether the call carried the emailed secret, or null when the request cannot be used (none,
 * used, expired, or another address).
 */
export async function claimSignupRequest(
  input: { id: string; secret: string | null; email: string },
  now = new Date(),
): Promise<{ emailProof: boolean } | null> {
  const row = await findSignupRequest(input.id);
  if (!row || row.email !== input.email.trim().toLowerCase()) return null;
  if (signupRequestState(row, now) !== "pending") return null;
  const [claimed] = await db
    .update(signupRequest)
    .set({ usedAt: now })
    .where(and(eq(signupRequest.id, row.id), isNull(signupRequest.usedAt), gt(signupRequest.expiresAt, now)))
    .returning({ id: signupRequest.id });
  if (!claimed) return null;
  return { emailProof: hasEmailProof(row, input.secret) };
}

/** Whether a request is still there to be claimed, without claiming it (for the human check). */
export async function signupRequestEmailProof(input: { id: string; secret: string | null; email: string }, now = new Date()) {
  const row = await findSignupRequest(input.id);
  if (!row || row.email !== input.email.trim().toLowerCase() || signupRequestState(row, now) !== "pending") return null;
  return { emailProof: hasEmailProof(row, input.secret) };
}

/** The sign-up after the claim failed: the link works again (while it has not expired). */
export async function releaseSignupRequest(id: string): Promise<void> {
  await db
    .update(signupRequest)
    .set({ usedAt: null })
    .where(and(eq(signupRequest.id, id), isNull(signupRequest.userId)));
}

/** After the account exists: which user the request became. */
export async function linkSignupRequestUser(id: string, email: string): Promise<void> {
  const [linked] = await db
    .update(signupRequest)
    .set({ userId: sql`(select ${user.id} from ${user} where ${user.email} = ${email.trim().toLowerCase()} limit 1)` })
    .where(eq(signupRequest.id, id))
    .returning({ userId: signupRequest.userId });
  // The funnel: recorded once the account exists, not when the link was claimed (a refused sign-up gives it back).
  await recordSignupStep("email_link_used", { signupRequestId: id, userId: linked?.userId ?? null });
}

/**
 * A request finished without the form: the person came back signed in with Google or GitHub. Only an
 * account made for it counts — created after the request, while it was pending — so an older account
 * that happens to have the address never marks the agent's request done.
 */
export async function completeSignupRequest(
  row: Pick<SignupRequest, "id" | "createdAt" | "expiresAt" | "usedAt">,
  account: { id: string; createdAt: Date },
  now = new Date(),
): Promise<boolean> {
  if (signupRequestState(row, now) !== "pending" || account.createdAt.getTime() < row.createdAt.getTime()) return false;
  const [done] = await db
    .update(signupRequest)
    .set({ usedAt: now, userId: account.id })
    .where(and(eq(signupRequest.id, row.id), isNull(signupRequest.usedAt)))
    .returning({ id: signupRequest.id });
  if (done) await recordSignupStep("email_link_used", { signupRequestId: row.id, userId: account.id, detail: { via: "social" } });
  return Boolean(done);
}

export async function signupRequestStatus(id: string): Promise<{ id: string; state: SignupRequestState } | null> {
  const row = await findSignupRequest(id);
  return row ? { id: row.id, state: signupRequestState(row) } : null;
}
