/**
 * The "where may we send this browser after sign-in?" check, in one place.
 *
 * Its own module, with no `server-only`, because three callers need exactly the same answer and a
 * disagreement between them is an open redirect: the sign-in form (`(auth)/login/page.tsx`), the
 * second-factor challenge page, and the server-side hook that builds the challenge URL
 * (`lib/auth.two-factor.ts`).
 */

/**
 * A path we are willing to navigate to, or `fallback`.
 *
 * Only a same-origin relative path passes. The control characters are the part that is easy to get
 * wrong, and the reason this is shared rather than written out three times: browsers **strip** tab,
 * carriage return and newline while parsing a URL, so a value like `/<tab>//evil.com` passes a
 * "starts with a single slash" test, reaches `location.href` still looking relative, and then
 * navigates off-site. Rejecting the prefixes alone is not enough, so everything below 0x20 (and
 * DEL) is refused outright.
 */
export function safeRelativePath(value: string | null | undefined, fallback: string | null = null): string | null {
  if (!value) return fallback;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(value)) return fallback;
  if (!value.startsWith("/")) return fallback;
  // `//host` is protocol-relative and `/\host` is treated the same way by several browsers.
  if (value.startsWith("//") || value.startsWith("/\\")) return fallback;
  return value;
}

/**
 * Header carrying a current authenticator code on a credential change the browser has to make
 * itself — adding or removing a passkey. The server checks it in `lib/auth.two-factor.ts`; this
 * file holds the name because a client component needs it too.
 */
export const TWO_FACTOR_CODE_HEADER = "x-cc-two-factor-code";
