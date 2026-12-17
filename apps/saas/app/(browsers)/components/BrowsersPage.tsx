import { requirePagePermission } from "@/lib/page-guard";
import { hasPermission } from "@/lib/permissions";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { runGetConnectedAppsView } from "@/app/(mcp)/lib/connections.server";
import { runGetBrowsers } from "../lib/browsers.server";
import { DevicesView } from "./DevicesView";

/**
 * /dashboard/devices: Browsers (owners and admins, docs/plans/browser-enrollment.md) and Apps
 * (every role: a member may connect a read-only MCP client and must be able to disconnect it).
 */
export default async function BrowsersPage() {
  const session = await requirePagePermission("viewConsole");
  const canManageBrowsers = hasPermission(session.memberRole, "manageBrowsers");
  const [browsers, apps] = await Promise.all([
    canManageBrowsers
      ? runGetBrowsers(session.organizationId, { userId: session.userId, memberRole: session.memberRole })
      : Promise.resolve(null),
    runGetConnectedAppsView(session),
  ]);
  return (
    <ConsolePage>
      <DevicesView browsers={browsers} apps={apps} />
    </ConsolePage>
  );
}
