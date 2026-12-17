import { getSession } from "@/lib/auth";
import { AuthError } from "@/lib/errors";
import { openFirewallLogs } from "@/app/(mitm)/lib/firewall-logs.server";
import { FIREWALL_LOGS_ENTRY, entryRedirect, entrySession, firewallPageEntry } from "@/app/(mitm)/lib/firewall-page-entry";

/**
 * `GET /dashboard/firewall/logs/open`: opens the firewall's own Logs page. The sidebar on the
 * firewall's pages links here, because only the console can sign the firewall's intent. See
 * `firewall-page-entry.ts`. `openFirewallLogs` checks the role, as it does for the button.
 */
export const dynamic = "force-dynamic";

export async function GET() {
  const location = await firewallPageEntry({
    entry: FIREWALL_LOGS_ENTRY,
    fallback: "/dashboard/firewall/logs",
    // Signed out goes to the login page; any other failure is reported by `firewallPageEntry`.
    session: () => entrySession(getSession, (error) => error instanceof AuthError),
    open: (s) => openFirewallLogs(s.organizationId, { userId: s.userId, email: s.user?.email ?? null, memberRole: s.memberRole ?? "" }),
  });
  return entryRedirect(location);
}
