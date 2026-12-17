import { getSession } from "@/lib/auth";
import { AuthError } from "@/lib/errors";
import { openLoginsPage } from "@/app/(user)/lib/logins.server";
import { LOGINS_ENTRY, entryRedirect, entrySession, firewallPageEntry } from "@/app/(mitm)/lib/firewall-page-entry";

/**
 * `GET /logins/open`: opens the firewall's Website logins page (the one **Add login** opens). The
 * sidebar on the firewall's pages links here, because only the console can sign the firewall's
 * intent. See `firewall-page-entry.ts`. `openLoginsPage` checks the role, as it does for the button.
 */
export const dynamic = "force-dynamic";

export async function GET() {
  const location = await firewallPageEntry({
    entry: LOGINS_ENTRY,
    fallback: "/settings/secrets",
    // Signed out goes to the login page; any other failure is reported by `firewallPageEntry`.
    session: () => entrySession(getSession, (error) => error instanceof AuthError),
    open: (s) => openLoginsPage({ organizationId: s.organizationId, userId: s.userId, memberRole: s.memberRole, email: s.user?.email ?? null }),
  });
  return entryRedirect(location);
}
