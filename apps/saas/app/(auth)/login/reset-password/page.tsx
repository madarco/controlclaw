import type { Metadata } from "next";
import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { accountBehindResetToken, reportUnconfirmedAccount } from "@/lib/auth.unconfirmed-account";
import { ResetPasswordClient } from "./ResetPasswordClient";

export const metadata: Metadata = {
  title: "Set a new password",
  // The address carries the reset token.
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

/**
 * Where the reset email's link lands, after better-auth checked the token (`?token=`, or
 * `?error=INVALID_TOKEN`). For an account whose address was never confirmed, it says first what the
 * reset also removes (`lib/auth.unconfirmed-account.ts`).
 */
export default async function ResetPasswordPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const raw = (await searchParams).token;
  const token = typeof raw === "string" ? raw : "";
  const target = token ? await accountBehindResetToken(await auth.$context, token) : null;
  // In a browser signed in to this same account the reset removes nothing (it only confirms the
  // address), so there is nothing to list.
  const here = target && !target.emailVerified ? await auth.api.getSession({ headers: await headers(), query: { disableCookieCache: true } }).catch(() => null) : null;
  const report = target && !target.emailVerified && here?.user.id !== target.userId ? await reportUnconfirmedAccount(target.userId) : null;
  return <ResetPasswordClient token={target ? token : null} email={target?.email ?? null} report={report} />;
}
