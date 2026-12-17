import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { ConnectedAppsPanel } from "@/app/(mcp)/components/ConnectedAppsPanel";
import type { ConnectedAppsView } from "@/app/(mcp)/lib/connections.schema";
import type { BrowsersView } from "../lib/browsers.schema";
import { BrowsersPanel } from "./BrowsersPanel";

/**
 * The Devices page (docs/features/devices.md): Browsers, then Apps. `browsers` is null for a role
 * that may not manage browsers (members), who see only their own apps.
 *
 * `live={false}` is what the demo page passes: nothing is called and nothing polls.
 */
export function DevicesView({
  browsers,
  apps,
  live = true,
}: {
  browsers: BrowsersView | null;
  apps: ConnectedAppsView;
  live?: boolean;
}) {
  return (
    <div data-testid="devices-page">
      <PageHead
        title="Devices"
        sub={
          browsers
            ? "The browsers that can open your agents, and the apps that use ControlClaw for you."
            : "The apps that use ControlClaw for you."
        }
      />
      {browsers ? <BrowsersPanel initial={browsers} live={live} className="mt-0" /> : null}
      <ConnectedAppsPanel initial={apps} live={live} className={browsers ? undefined : "mt-0"} />
    </div>
  );
}
