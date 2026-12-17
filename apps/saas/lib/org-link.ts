import { consoleBrowserBase } from "./console-browser";

/**
 * A console link for one organization, for email: `/org/<id>?to=<path>` opens `path` in that
 * organization, and asks first when the reader is signed in to another one
 * (`app/(iam)/org/[organizationId]/page.tsx`). Someone in two organizations otherwise lands on the
 * right page of the wrong one.
 */
export function orgLink(base: string, organizationId: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/org/${encodeURIComponent(organizationId)}?to=${encodeURIComponent(path)}`;
}

/** The app's public URL, as the emails use it: the `ts.net` one on a self-hosted console with Remote access. */
export const emailBaseUrl = () => consoleBrowserBase(process.env.BETTER_AUTH_URL || process.env.NEXT_PUBLIC_APP_URL || "");
