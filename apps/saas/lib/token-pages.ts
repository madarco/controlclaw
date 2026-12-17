/**
 * Pages whose address carries a sign-in or reset token in its query: the page that asks before an
 * email link removes anything, and the page that sets a new password. Each page drops the query
 * after it loads, but a page view can be reported before that, so whatever records addresses
 * (Vercel Analytics, Speed Insights) drops it too.
 */
/** Where the reset email's link lands, after better-auth checks the token. */
export const RESET_PASSWORD_PAGE = "/login/reset-password";

/** The page that asks before an email link removes anything. */
export const CONFIRM_ADDRESS_PAGE = "/login/confirm-address";

export const TOKEN_PAGES = [CONFIRM_ADDRESS_PAGE, RESET_PASSWORD_PAGE];

/** Whether this path is one of the token pages. */
export function onTokenPage(pathname: string | null): boolean {
  return !!pathname && TOKEN_PAGES.includes(pathname.replace(/\/$/, ""));
}

/** The address without its query and fragment on a token page; any other address as it is. */
export function withoutToken(url: string): string {
  try {
    const parsed = new URL(url);
    if (!TOKEN_PAGES.includes(parsed.pathname.replace(/\/$/, ""))) return url;
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url;
  }
}
