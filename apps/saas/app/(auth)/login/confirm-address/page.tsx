import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { accountBehindLink, readProofLink, reportUnconfirmedAccount } from "@/lib/auth.unconfirmed-account";
import { ConfirmAddressClient } from "./ConfirmAddressClient";

export const metadata: Metadata = {
  title: "Confirm your address",
  // The address carries the link's token.
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

/**
 * Where an email link or the confirmation link of an unconfirmed account lands first, from a browser
 * not signed in to it (`lib/auth.unconfirmed-account.ts`). It says what continuing removes; nothing is
 * removed until the person presses Continue, so a link scanner that fetches the URL changes nothing.
 */
export default async function ConfirmAddressPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const raw = (await searchParams).next;
  const context = await auth.$context;
  const link = readProofLink(typeof raw === "string" ? raw : null);
  const target = link ? await accountBehindLink(context, link.kind, link.token) : null;
  if (link && target?.emailVerified) redirect(link.next);
  const report = target && !target.banned ? await reportUnconfirmedAccount(target.userId) : null;
  return <ConfirmAddressClient next={link && report ? link.next : null} report={report} />;
}
