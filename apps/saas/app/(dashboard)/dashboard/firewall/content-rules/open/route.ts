import { getSession } from "@/lib/auth";
import { AuthError } from "@/lib/errors";
import { openContentRulesPage } from "@/app/(security)/lib/content-rules.server";
import { CONTENT_RULES_ENTRY, entryRedirect, entrySession, firewallPageEntry } from "@/app/(mitm)/lib/firewall-page-entry";

/**
 * `GET /dashboard/firewall/content-rules/open`: opens the firewall's own Content rules page (what is
 * held, what was stopped). The sidebar on the firewall's pages links here; see
 * `firewall-page-entry.ts`. `openContentRulesPage` checks the role, as it does for the button.
 */
export const dynamic = "force-dynamic";

export async function GET() {
  const location = await firewallPageEntry({
    entry: CONTENT_RULES_ENTRY,
    fallback: "/dashboard/security?type=messages",
    session: () => entrySession(getSession, (error) => error instanceof AuthError),
    open: (s) => openContentRulesPage({ organizationId: s.organizationId, userId: s.userId, memberRole: s.memberRole, email: s.user?.email ?? null }),
  });
  return entryRedirect(location);
}
