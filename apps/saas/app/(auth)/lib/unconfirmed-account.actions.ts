"use server";

import { auth } from "@/lib/auth";
import { accountBehindLink, claimUnconfirmedAccount, readProofLink } from "@/lib/auth.unconfirmed-account";

export type ProveAddressResult = { ok: true; next: string } | { ok: false; error: string };

/**
 * "Continue and sign in" on `/login/confirm-address`: a person, not a link scanner, opened the email
 * link or the confirmation link of an unconfirmed account. Remove every other way in, then send the
 * browser back to the link, which signs in as usual (`lib/auth.unconfirmed-account.ts`).
 *
 * The link's token is the only thing that names the account, so this proves the inbox as the link
 * itself does. Nothing is removed for an account that is confirmed already.
 */
export async function proveAddress(next: string): Promise<ProveAddressResult> {
  const context = await auth.$context;
  const link = readProofLink(next);
  if (!link) return { ok: false, error: "This link doesn’t work. Ask for a new sign-in link." };
  try {
    const target = await accountBehindLink(context, link.kind, link.token);
    if (!target) return { ok: false, error: "This link has expired or was already used. Ask for a new sign-in link." };
    if (target.banned) return { ok: false, error: "This account can’t sign in. Contact ControlClaw support." };
    if (!target.emailVerified) await claimUnconfirmedAccount(target.userId, link.kind, link.token);
    return { ok: true, next: link.next };
  } catch (error) {
    console.error("[confirm-address] failed", error);
    return { ok: false, error: "Couldn’t finish. Try the link again in a minute." };
  }
}
