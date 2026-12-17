"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, MailCheck, ShieldCheck } from "lucide-react";
import type { HumanCheckChallenge } from "../lib/human-check.shared";

/**
 * The "Confirm you're human" step (`docs/features/sign-up.md`). It shows only when the server's
 * sign-up check refused a call (`HUMAN_CHECK_REQUIRED`): most people never see it.
 *
 * With a Turnstile site key, Cloudflare's widget: one click, then `onToken` and the page retries the
 * call with the token. Without one (production before the owner adds keys), the page offers to email
 * a link instead (`emailFallback`).
 */

type TurnstileApi = {
  render: (el: HTMLElement, options: Record<string, unknown>) => string;
  remove: (id: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let scriptPromise: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  scriptPromise ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT_SRC;
    script.async = true;
    script.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("Turnstile did not load")));
    script.onerror = () => {
      scriptPromise = null;
      reject(new Error("Turnstile did not load"));
    };
    document.head.appendChild(script);
  });
  return scriptPromise;
}

export function TurnstileWidget({ siteKey, onToken }: { siteKey: string; onToken: (token: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const onTokenRef = useRef(onToken);
  onTokenRef.current = onToken;
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let widgetId: string | null = null;
    let cancelled = false;
    loadTurnstile()
      .then((api) => {
        if (cancelled || !ref.current) return;
        widgetId = api.render(ref.current, {
          sitekey: siteKey,
          theme: document.documentElement.classList.contains("dark") ? "dark" : "light",
          callback: (token: string) => onTokenRef.current(token),
          "error-callback": () => setFailed(true),
        });
      })
      .catch(() => setFailed(true));
    return () => {
      cancelled = true;
      if (widgetId) window.turnstile?.remove(widgetId);
    };
  }, [siteKey]);

  return (
    <div>
      <div ref={ref} data-testid="turnstile-widget" style={{ minHeight: 65 }} />
      {failed ? <p className="ob-error">The check didn’t load. Reload the page and try again.</p> : null}
    </div>
  );
}

export function HumanCheckPanel({
  challenge,
  onToken,
  busy,
  emailFallback,
}: {
  challenge: HumanCheckChallenge;
  onToken: (token: string) => void;
  busy?: boolean;
  /** Without Turnstile keys: email `email` a link that finishes the sign-up. */
  emailFallback?: { email: string; send: () => Promise<void>; sent: boolean; error?: string };
}) {
  const [sending, setSending] = useState(false);
  return (
    <div className="ob-notice" data-testid="human-check" style={{ flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
        <ShieldCheck size={16} />
        <span>
          <strong>Confirm you’re human.</strong>{" "}
          {challenge.turnstileSiteKey
            ? "We couldn’t tell from your browser. Tick the box below and we’ll create your account."
            : "We couldn’t tell from your browser, so we’ll email you a link to finish."}
        </span>
      </div>
      {challenge.turnstileSiteKey ? (
        busy ? (
          <span style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <Loader2 size={16} style={{ animation: "ob-spin 0.7s linear infinite" }} /> Creating your account…
          </span>
        ) : (
          <TurnstileWidget siteKey={challenge.turnstileSiteKey} onToken={onToken} />
        )
      ) : emailFallback ? (
        emailFallback.sent ? (
          <span data-testid="human-check-email-sent" style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
            <MailCheck size={16} /> We sent a link to {emailFallback.email}. Open it to create your account.
          </span>
        ) : (
          <>
            <button
              type="button"
              className="btn btn-primary"
              disabled={sending}
              data-testid="human-check-email"
              onClick={async () => {
                setSending(true);
                try {
                  await emailFallback.send();
                } finally {
                  setSending(false);
                }
              }}
            >
              {sending ? "Sending…" : `Email the link to ${emailFallback.email}`}
            </button>
            {emailFallback.error ? <p className="ob-error">{emailFallback.error}</p> : null}
          </>
        )
      ) : (
        <span>Open the link we emailed to you to finish.</span>
      )}
    </div>
  );
}
