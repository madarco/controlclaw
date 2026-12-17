"use client";

import { useState } from "react";
import { usePathname } from "next/navigation";
import { MailCheck } from "lucide-react";
import { authClient } from "@/lib/auth.client";
import { cn } from "@/lib/utils";

/**
 * For a signed-in account whose address was never confirmed (it signed up with a password): send the
 * confirmation link. Opened in this same browser it confirms the address and removes nothing, since
 * whoever is signed in here also holds the inbox (`lib/auth.unconfirmed-account.ts`). Opened anywhere
 * else it asks first, and continuing there removes the other ways in.
 *
 * `bar` is the console's banner row; otherwise a card (Settings, Security).
 */
export function ConfirmAddressNotice({ email, bar = false }: { email: string; bar?: boolean }) {
  const [state, setState] = useState<"idle" | "sending" | "sent" | "failed">("idle");
  const pathname = usePathname();

  async function send() {
    setState("sending");
    const back = typeof window === "undefined" ? "/dashboard" : window.location.pathname;
    const { error } = await authClient.sendVerificationEmail({ email, callbackURL: back }).catch(() => ({ error: true }));
    setState(error ? "failed" : "sent");
  }

  const text =
    state === "sent"
      ? `Sent to ${email}. Open the link in this browser: it confirms your address and changes nothing else.`
      : state === "failed"
        ? "Couldn’t send the link. Try again in a minute."
        : `Confirm that ${email} is yours. Until you do, someone with your inbox can remove your password and passkeys.`;

  // Settings, Security shows it as a card of its own. An empty element, not nothing: the console's
  // grid has given the banner its row, and the header must stay in the next one.
  if (bar && pathname === "/settings/security") return <div aria-hidden />;

  return (
    <div
      role="status"
      data-testid="confirm-address-notice"
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]",
        bar ? "bg-ask px-4 py-[7px] font-medium text-ask-fg md:px-[18px]" : "rounded-lg border border-ask-border bg-ask-soft p-4 text-ask-fg",
      )}
    >
      <MailCheck className="h-4 w-4 shrink-0" />
      <span className="min-w-0 flex-1 break-words">{text}</span>
      {state === "sent" ? null : (
        <button
          type="button"
          className="shrink-0 underline underline-offset-2 disabled:opacity-60"
          onClick={() => void send()}
          disabled={state === "sending"}
          data-testid="confirm-address-send"
        >
          {state === "sending" ? "Sending…" : "Email me the link"}
        </button>
      )}
    </div>
  );
}
