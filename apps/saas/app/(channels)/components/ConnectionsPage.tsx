import { requirePagePermission } from "@/lib/page-guard";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { runListConnections } from "../lib/channels.server";
import { ConnectionsPanel } from "./ConnectionsPanel";

/** `/dashboard/inbound`: the organization's channels, and which agent each one is on. */
export default async function ConnectionsPage() {
  const session = await requirePagePermission("manageInboundChannels");
  // `readBox: false`: the page is the database's answer, drawn at once. The panel then asks each
  // agent's box on its own, so one that is asleep no longer holds the page, or the other agents,
  // for 12s.
  const initial = await runListConnections(session.organizationId, session.memberRole ?? "", new Date(), { readBox: false });

  return (
    <ConsolePage>
      {/* The heading lives in the panel: its one action — Add channel — opens a dialog only the
          panel knows about, and the redesign puts that action in the page header. */}
      <ConnectionsPanel initial={initial} />
    </ConsolePage>
  );
}
