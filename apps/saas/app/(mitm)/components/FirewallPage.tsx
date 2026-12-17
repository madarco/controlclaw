import { requirePagePermission } from "@/lib/page-guard";
import { runGetFirewall } from "../lib/firewall.rpc";
import { runGetFirewallUpdate } from "../lib/firewall-update.server";
import { findOrgMitmBox } from "../lib/firewall-commands.server";
import { runGetSshAccess } from "@/app/(ssh)/lib/ssh-access.server";
import { runGetDiskStatus } from "@/app/(vm)/lib/disk.server";
import { hasEncryptedDisk } from "@/app/(vm)/lib/disk-pairing";
import type { DiskStatusView } from "@/app/(vm)/lib/disk.schema";
import type { SshAccessView } from "@/app/(ssh)/lib/ssh.schema";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { FirewallPanel } from "./FirewallPanel";
import { CodeRecipientsCard } from "./CodeRecipientsCard";
import { runGetCodeRecipients } from "@/app/(channels)/lib/channels.server";
import { loadEgressAiView } from "../lib/egress-ai.server";
import { runGetAgentMcp } from "@/app/(mcp)/lib/agent-mcp.server";
import { AddFirewallYouRunCard } from "@/app/(vm)/components/Adoption";
import { byocEnabled } from "@/lib/byoc";
import { hasPermission, type MemberRole } from "@/lib/permissions";

export default async function FirewallPage() {
  const session = await requirePagePermission("manageFirewall");
  const [initial, update, recipients, box, ai, agentMcp] = await Promise.all([
    runGetFirewall(session.organizationId, session.memberRole),
    runGetFirewallUpdate(session.organizationId, { userId: session.userId, memberRole: session.memberRole }),
    // Who can confirm a change (T-83). From the firewall's own heartbeat, so this is a column read
    // and not a call out to a box — it works even on a firewall nothing can reach right now, which
    // is exactly when somebody comes to this page to find out why nothing can be confirmed.
    runGetCodeRecipients(session.organizationId, session.memberRole),
    // The box row, because shell access is asked for by id and this page is the one place that
    // has no id in its URL — there is one firewall per organization.
    findOrgMitmBox(session.organizationId),
    // The AI review card. Who may change it is still `manageEgressRules`, decided in the view.
    loadEgressAiView(session.organizationId, session.memberRole),
    // "Agents can edit ControlClaw settings". Who may change it is still `manageAgents`, decided in the view.
    runGetAgentMcp(session.organizationId, session.memberRole).catch(() => null),
  ]);
  let ssh: SshAccessView | null = null;
  let disk: DiskStatusView | null = null;
  const adopted = box?.provider === "adopted";
  if (box && !adopted) {
    // An organization with no firewall box has nothing to open, and a read that fails must not
    // take the whole Firewall page down with it: the buttons above this section are how somebody
    // fixes a box that is misbehaving.
    ssh = await runGetSshAccess(session.organizationId, { userId: session.userId, memberRole: session.memberRole }, box.id).catch(
      () => null,
    );
    // Same reasoning, and it matters more here: a locked firewall is exactly when the rest of this
    // page cannot load anything from the box, and the Disk card is the one thing that still works.
    // A firewall in Docker has no encrypted disk (`hasEncryptedDisk`), so it has no Encrypted disk section.
    disk = hasEncryptedDisk(box) ? await runGetDiskStatus(session.organizationId, box.id).catch(() => null) : null;
  }

  return (
    <ConsolePage>
      {/* No firewall yet: one the organization runs on its own machine can be added (docs/plans/byoc.md). */}
      {!box && byocEnabled() ? (
        <div className="mb-4">
          <AddFirewallYouRunCard canManage={hasPermission((session.memberRole ?? "") as MemberRole, "manageFirewall")} />
        </div>
      ) : null}
      <FirewallPanel
        initial={initial}
        update={update}
        ssh={ssh}
        disk={disk}
        vmId={box?.id ?? null}
        ai={ai}
        agentMcp={agentMcp}
        codes={<CodeRecipientsCard initial={recipients} />}
      />
    </ConsolePage>
  );
}
