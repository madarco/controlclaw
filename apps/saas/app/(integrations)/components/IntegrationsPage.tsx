import { requirePagePermission } from "@/lib/page-guard";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { runListConnectors } from "../lib/connectors.server";
import { runListMcpServers } from "../lib/mcp-servers.server";
import { IntegrationsPageView } from "./IntegrationsPageView";
import { runGetDrive } from "@/app/(drive)/lib/drive.server";
import { runGetGoogle } from "@/app/(google)/lib/google.server";
import { getAgentMail } from "@/app/(agentmail)/lib/agentmail.server";
import { getPhone } from "@/app/(phone)/lib/phone.server";
import { emptyPhone } from "@/app/(phone)/lib/phone.schema";

/**
 * `/dashboard/integrations`: the organization's connected apps, and which agents may use them.
 *
 * A three-step strip says how a connection works, then the four official cards, then every other
 * app (the Open Connector catalog, inline). The Google card summarises and links to
 * `/dashboard/integrations/google`, where the OAuth client, the services, the Gmail push and the per-agent grant are set up
 * (docs/plans/google-setup-page.md). The Drive folders card links to
 * `/dashboard/integrations/drive-folders`. Drive folders use a service account key and never the
 * Google account, so they are a separate integration: inside the Google page, people took them for
 * a part of it that needed the account first.
 */
export default async function IntegrationsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requirePagePermission("manageIntegrations");
  const source = (await searchParams).source;
  const [initial, drive, google, mail, phone, mcp] = await Promise.all([
    runListConnectors(session.organizationId, session.memberRole ?? ""),
    runGetDrive(session.organizationId, session.memberRole ?? ""),
    runGetGoogle(session.organizationId, session.memberRole ?? ""),
    // A card's status is a summary: a read that fails shows it as not set up, not a broken page.
    getAgentMail(session.organizationId, session.memberRole ?? "").catch(() => ({ account: null, inboxes: [], agents: [] })),
    getPhone(session.organizationId).catch(() => ({ summary: emptyPhone, needsToken: false, agents: [] })),
    runListMcpServers(session.organizationId, session.memberRole ?? "").catch((error) => {
      console.error("mcpServers.list failed", error);
      return null;
    }),
  ]);

  return (
    <ConsolePage>
      <IntegrationsPageView connectors={initial} drive={drive} google={google} mail={mail} phone={phone} mcp={mcp} panel={source === "mcp" ? { initialSource: "mcp" } : undefined} />
    </ConsolePage>
  );
}
