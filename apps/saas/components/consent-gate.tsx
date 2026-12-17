"use client";

import { useEffect, useRef, useState } from "react";
import { ChatwootWidget } from "@/app/(support)/components/ChatwootWidget";
import type { ChatwootConfig } from "@/app/(support)/lib/chatwoot";
import { CONSENT_BANNER_ENABLED, CONSENT_KEY, CONSENT_REOPEN_EVENT, clearOptionalCookies, readConsent, reopenConsent, writeConsent, type Consent } from "@/lib/consent";

/**
 * The only place the support chat (Chatwoot, `app/(support)`) is mounted, and the banner that decides
 * whether it is: it carries the signed-in person's id, email and name to a third party, so it waits
 * for a yes.
 *
 * `mounted` is load-bearing rather than defensive. The choice is in `localStorage` (see
 * `lib/consent.ts`), which the server cannot read, so the first render has to be the same on both
 * sides: nothing. Once mounted we know the answer, and it is either a banner or the chat, never both.
 */
export function ConsentGate(props: { chatwoot: ChatwootConfig | null }) {
  // Off (`NEXT_PUBLIC_CONSENT_BANNER` unset, as on previews and in dev): no banner, and so nothing
  // behind it either, since nobody can accept.
  if (!CONSENT_BANNER_ENABLED) return null;
  return <Gate {...props} />;
}

function Gate({ chatwoot }: { chatwoot: ChatwootConfig | null }) {
  const [mounted, setMounted] = useState(false);
  const [consent, setConsent] = useState<Consent | null>(null);
  const [asked, setAsked] = useState(false);
  // Whether anything optional has actually been in this page's tree. Withdrawing consent has to do
  // more than stop rendering when it has.
  const loaded = useRef(false);

  useEffect(() => {
    const initial = readConsent();
    // A tag still running while `revoke()` reloads the page can set its cookie again after they
    // were cleared, so a page that starts out denied clears them once more.
    if (initial === "denied") clearOptionalCookies();
    setConsent(initial);
    setMounted(true);
    const reopen = () => setAsked(true);
    // Another tab answering counts. Without this a visitor who rejects in one tab is still being
    // measured in the other one for as long as it stays open.
    const crossTab = (e: StorageEvent) => {
      if (e.key !== null && e.key !== CONSENT_KEY) return;
      const next = readConsent();
      if (next === "denied" && loaded.current) return revoke();
      setConsent(next);
      setAsked(false);
    };
    window.addEventListener(CONSENT_REOPEN_EVENT, reopen);
    window.addEventListener("storage", crossTab);
    return () => {
      window.removeEventListener(CONSENT_REOPEN_EVENT, reopen);
      window.removeEventListener("storage", crossTab);
    };
  }, []);

  if (consent === "granted") loaded.current = true;

  /**
   * Taking consent back, which is the only part of this that cannot be done by rendering.
   *
   * Unmounting the chat leaves its script and iframe in the page, so a visitor who accepted and then
   * rejected would keep them until they navigated away. Clear the cookies, then reload: the reload is
   * what removes them, and it is the only thing that reliably does.
   */
  function revoke() {
    clearOptionalCookies();
    window.location.reload();
  }

  function choose(value: Consent) {
    writeConsent(value);
    if (value === "denied" && loaded.current) return revoke();
    setConsent(value);
    setAsked(false);
  }

  if (!mounted) return null;

  const showBanner = asked || consent === null;

  return (
    <>
      {consent === "granted" && chatwoot ? <ChatwootWidget config={chatwoot} hidden={showBanner} /> : null}
      {showBanner && <ConsentBanner current={consent} onChoose={choose} />}
    </>
  );
}

/**
 * Accept and Reject are the same element with the same size and the same weight, one button apart.
 * That is the requirement, not a style choice: a Reject that is a text link next to a filled Accept
 * is the pattern regulators keep fining people for.
 */
function ConsentBanner({ current, onChoose }: { current: Consent | null; onChoose: (v: Consent) => void }) {
  const box = useRef<HTMLDivElement>(null);

  // The banner is fixed to the bottom, so without this it sits on top of whatever is down there —
  // the last row of a long settings page, a danger-zone button, the footer. Pad the body by exactly
  // its height while it is up, and put the padding back when it goes.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const previous = document.body.style.paddingBottom;
    const apply = () => {
      document.body.style.paddingBottom = `${el.offsetHeight}px`;
    };
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(el);
    return () => {
      observer.disconnect();
      document.body.style.paddingBottom = previous;
    };
  }, []);

  return (
    <div
      ref={box}
      role="dialog"
      aria-modal="false"
      aria-labelledby="cc-consent-title"
      className="fixed inset-x-0 bottom-0 z-50 border-t border-line bg-surface shadow-[0_-8px_24px_-12px_rgba(0,0,0,0.18)]"
    >
      <div className="mx-auto flex max-w-[1200px] flex-col gap-4 px-7 py-5 md:flex-row md:items-center md:justify-between">
        <div className="max-w-[68ch]">
          <p id="cc-consent-title" className="text-sm font-semibold text-ink">
            Support chat
          </p>
          <p className="mt-1 text-[13.5px] leading-relaxed text-ink-2">
            We would like to load the support chat. It isn’t needed to use ControlClaw, and we don’t load it until you say yes.
            Signing in and running an agent work either way.{" "}
            <a href="/privacy#cookies" className="underline hover:text-ink">
              What this covers
            </a>
            .
          </p>
        </div>
        {/* Full width each on a phone, so both are the same easy tap; the pair stays identical. */}
        <div className="flex shrink-0 gap-2.5">
          <button
            type="button"
            onClick={() => onChoose("denied")}
            className="flex-1 md:flex-none md:min-w-[104px] rounded-lg border border-line px-4 py-2 text-sm font-medium text-ink transition-colors hover:bg-brand-soft"
          >
            Reject
          </button>
          <button
            type="button"
            onClick={() => onChoose("granted")}
            className="flex-1 md:flex-none md:min-w-[104px] rounded-lg border border-line px-4 py-2 text-sm font-medium text-ink transition-colors hover:bg-brand-soft"
          >
            Accept
          </button>
        </div>
      </div>
      {current !== null && (
        <p className="pb-4 text-center text-[12.5px] text-ink-2">
          Currently {current === "granted" ? "accepted" : "rejected"}.
        </p>
      )}
    </div>
  );
}

/**
 * "Cookies", in the footer and on the privacy page: it brings the banner back so a visitor can change
 * their mind, which is the half of a consent control that usually goes missing.
 *
 * A button, not a link, because it opens something on the page it is on. Styled by the caller so it
 * sits in a row of links without looking like the odd one out.
 */
export function CookiePreferencesLink({ className }: { className?: string }) {
  // With the banner off there is nothing to reopen.
  if (!CONSENT_BANNER_ENABLED) return null;
  return (
    <button type="button" onClick={reopenConsent} className={className}>
      Cookies
    </button>
  );
}
