import { notFound } from "next/navigation";
import { ORPCError } from "@orpc/server";
import { getSession } from "@/lib/auth";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { runListAgentChannels } from "@/app/(channels)/lib/channels.server";
import { runListAgentLlm } from "@/app/(llm)/lib/llm.server";
import { runGetAgentTailscale } from "@/app/(tailscale)/lib/tailscale.server";
import { runGetAgentMacApp } from "@/app/(mac)/lib/mac.server";
import { runGetAgentSettings } from "../lib/agent-settings.server";
import { runGetAgentUpdate } from "../lib/agent-update.server";
import { runGetSshAccess } from "@/app/(ssh)/lib/ssh-access.server";
import { runGetDiskStatus } from "@/app/(vm)/lib/disk.server";
import { runGetAgentTemplate } from "@/app/(templates)/lib/template-run.server";
import { cookies } from "next/headers";
import { hasPermission } from "@/lib/permissions";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { loadSetupFacts, setupSkipsFrom } from "../lib/setup-wizard.server";
import type { SetupFacts } from "../lib/setup-wizard";
import { AgentSettingsPanel } from "./AgentSettingsPanel";

/** `/dashboard/agents/[id]`: one page for everything about an agent. */
export default async function AgentSettingsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getSession();
  const role = session.memberRole ?? "";
  let initial, channels, llm, update, ssh, tailscale, mac, disk, template, setupFacts, cookieStore;
  try {
    // Every loader here answers from the database, in one round. The four that would otherwise
    // read the box get `readBox: false`: those reads cost 12-15s against an agent that has gone
    // quiet, and they held up the whole page for data each panel asks for again on mount anyway.
    const deferred = { readBox: false };
    [initial, channels, llm, update, ssh, tailscale, mac, disk, template, setupFacts, cookieStore] = await Promise.all([
      runGetAgentSettings(session.organizationId, id, role),
      runListAgentChannels(session.organizationId, id, role, new Date(), deferred),
      runListAgentLlm(session.organizationId, id, role, new Date(), deferred),
      runGetAgentUpdate(session.organizationId, id, deferred),
      runGetSshAccess(session.organizationId, { userId: session.userId, memberRole: role }, id),
      runGetAgentTailscale(session.organizationId, id, role, new Date(), deferred),
      runGetAgentMacApp(session.organizationId, id, role, new Date(), deferred),
      runGetDiskStatus(session.organizationId, id),
      runGetAgentTemplate(session.organizationId, id, session.memberRole),
      // The setup wizard on the Home tab, for whoever sets agents up. Never a reason for the page to fail.
      hasPermission(role, "manageAgents")
        ? loadSetupFacts(session.organizationId, { vmIds: [id], todo: false }).catch((error) => {
            console.error("[agent] setup steps could not be read", error);
            return [] as SetupFacts[];
          })
        : ([] as SetupFacts[]),
      cookies(),
    ]);
  } catch (error) {
    // Only "this agent is not yours / does not exist" is a 404. Several loaders run here, and a
    // transient failure in any of them must surface as an error, not as a missing agent.
    if (error instanceof ORPCError && error.code === "NOT_FOUND") notFound();
    throw error;
  }

  return (
    <ConsolePage>
      <AgentSettingsPanel
        initial={initial}
        channels={channels}
        llm={llm}
        update={update}
        ssh={ssh}
        tailscale={tailscale}
        mac={mac}
        disk={disk}
        template={template}
        wizard={setupFacts[0] ? { facts: setupFacts[0], skipped: setupSkipsFrom(cookieStore, [id]), canMark: !!session.memberRole && mayApply(session.memberRole) } : null}
      />
    </ConsolePage>
  );
}
