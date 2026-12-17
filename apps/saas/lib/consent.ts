/**
 * The visitor's choice about the optional parts of the page, and the one place that decides what
 * "optional" means.
 *
 * The support chat (Chatwoot) loads only after the visitor accepts. Nothing here is a "necessary cookies" carve-out for something we would rather
 * keep: the session cookie and the short-lived cookie an agent box issues are not in this file
 * because they are not optional, and Sentry is not in it because error reporting is not measurement
 * (see `apps/saas/docs/features/consent.md`).
 *
 * ## Why localStorage and not a cookie
 *
 * A cookie is the usual home for this, and it is the wrong one here. Boxes and the console share
 * `controlclaw.com` as their registrable domain until T-69, so a page on any box can set a cookie the
 * browser then sends to the console (`lib/auth.cookies.ts` has the long version). A box could
 * therefore answer this question on a visitor's behalf. `localStorage` is scoped to the exact origin,
 * so `controlclaw.com` is the only thing that can write it, and a consent choice is per-browser
 * anyway — there is nothing a server needs to do with it.
 *
 * The cost is that the answer is not available during server rendering, which is why the gate renders
 * nothing until it has mounted. That is the right way round: a first paint with no banner and no tags
 * is correct, and a first paint with tags would not be.
 */
/**
 * Whether this deployment shows the banner at all. `NEXT_PUBLIC_CONSENT_BANNER` set to `1` or `true`
 * turns it on; anything else, unset included, leaves it off. It is set on Vercel production only.
 *
 * Off means off for everything behind the banner too: with no banner nobody can accept, so the Google
 * tags and the support chat never load. That keeps previews, `vercel dev` and local dev from sending
 * analytics. The value is inlined at build time, so the env var must be referenced literally here.
 */
export function consentBannerEnabled(value: string | undefined = process.env.NEXT_PUBLIC_CONSENT_BANNER): boolean {
  return value === "1" || value === "true";
}

export const CONSENT_BANNER_ENABLED = consentBannerEnabled();

export const CONSENT_KEY = "cc.consent";

export type Consent = "granted" | "denied";

/** The stored choice, or `null` when nobody has chosen yet. Safe in a private window. */
export function readConsent(): Consent | null {
  try {
    const raw = window.localStorage.getItem(CONSENT_KEY);
    return raw === "granted" || raw === "denied" ? raw : null;
  } catch {
    // Storage can throw outright (Safari in a locked-down profile, a blocked third-party frame).
    // Unreadable means undecided, which means nothing optional loads.
    return null;
  }
}

export function writeConsent(value: Consent): void {
  try {
    window.localStorage.setItem(CONSENT_KEY, value);
  } catch {
    // The choice does not survive the tab, and that is better than refusing to honour it at all.
  }
}

/**
 * The footer link and the privacy page ask for the banner back by dispatching this. An event rather
 * than shared state because the two are in different trees — the banner lives in the root layout and
 * the link lives in the marketing footer.
 */
export const CONSENT_REOPEN_EVENT = "cc:consent-reopen";

export function reopenConsent(): void {
  window.dispatchEvent(new Event(CONSENT_REOPEN_EVENT));
}

/**
 * Cookies the optional parts set, cleared when consent is withdrawn.
 *
 * Only the ones their own scripts set from JavaScript: Chatwoot's `cw_*` (`cw_conversation`,
 * `cw_user_<token>`). `_ga`, `_gid`, `_gcl_*` (Google's tags) and `intercom-*` are still cleared:
 * the console loaded those once, and a visitor who accepted then may have them. Nothing
 * `HttpOnly` is in this list and nothing of ours is — the session cookie is not optional, and
 * clearing it would sign the visitor out for saying no to analytics.
 */
const OPTIONAL_COOKIE = /^(_ga|_gid|_gcl|_gac_|intercom-|cw_)/;

/**
 * Take back what the optional tags left behind.
 *
 * Unmounting the components does not do this. `next/script` leaves the script it injected, the
 * globals it made and the cookies it set exactly where they are, so a visitor who accepts and then
 * rejects would keep the chat for the rest of the session — the one promise this feature makes that
 * would not have been kept. The caller reloads afterwards, which is what actually gets the script and
 * the chat's iframe out of the page.
 *
 * Cookies are cleared for the exact host and for the registrable domain, because a tag may have set
 * either, and a cookie is only removable through the domain it was set on.
 */
export function clearOptionalCookies(): void {
  clearCookies(OPTIONAL_COOKIE);
}

/** Clear every cookie whose name matches, on the exact host and on the registrable domain. */
export function clearCookies(pattern: RegExp): void {
  try {
    const host = window.location.hostname;
    // `a.b.co.uk` is why this is the last two labels and not a real PSL lookup: it is a best-effort
    // second attempt next to the exact host, and a wrong guess simply clears nothing.
    const parent = host.split(".").slice(-2).join(".");
    const domains = [undefined, host, `.${host}`, `.${parent}`];
    for (const entry of document.cookie.split(";")) {
      const name = entry.split("=")[0]?.trim();
      if (!name || !pattern.test(name)) continue;
      for (const domain of domains) {
        document.cookie = `${name}=; Max-Age=0; path=/${domain ? `; domain=${domain}` : ""}`;
      }
    }
  } catch {
    // A locked-down profile that will not let us read document.cookie has nothing to clear either.
  }
}
