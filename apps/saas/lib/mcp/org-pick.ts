import { SESSION_COOKIE_PREFIX, cookiesAreSecure } from "@/lib/auth.cookies";

/**
 * Marks that the person picked an organization on `/oauth/organization` in this session.
 * better-auth asks `postLogin.shouldRedirect` again after the pick and has no flag of its own for
 * "already picked", so the answer is this cookie: its value is the session id, and it lasts five
 * minutes. `__Host-` on https, like every console cookie, so no box can set it.
 */
export const ORG_PICK_COOKIE = `${SESSION_COOKIE_PREFIX}.oauth_org`;
export const ORG_PICK_MAX_AGE_SECONDS = 5 * 60;

export function orgPickCookie(sessionId: string): string {
  return [
    `${ORG_PICK_COOKIE}=${encodeURIComponent(sessionId)}`,
    "Path=/",
    `Max-Age=${ORG_PICK_MAX_AGE_SECONDS}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(cookiesAreSecure() ? ["Secure"] : []),
  ].join("; ");
}

/** True when this session already picked an organization for the OAuth flow in progress. */
export function pickedThisSession(headers: Headers, sessionId: string): boolean {
  const cookie = headers.get("cookie") ?? "";
  const values = cookie
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${ORG_PICK_COOKIE}=`))
    .map((part) => decodeURIComponent(part.slice(ORG_PICK_COOKIE.length + 1)));
  // Two copies read as none, as for every console cookie a box could try to shadow.
  return values.length === 1 && values[0] === sessionId;
}
