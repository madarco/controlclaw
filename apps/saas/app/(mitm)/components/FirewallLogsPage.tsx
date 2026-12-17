import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { requirePagePermission } from "@/lib/page-guard";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { openRefusal } from "@/app/(vm)/lib/open-link.server";
import { findOrgMitmBox } from "../lib/firewall-commands.server";
import { OpenFirewallLogsCard } from "./OpenFirewallLogsCard";

/** `/dashboard/firewall/logs`: the firewall's service journals and last update, read on the firewall. */
export default async function FirewallLogsPage() {
  const session = await requirePagePermission("manageFirewall");
  const box = await findOrgMitmBox(session.organizationId);
  const hostname = box ? agentHostname(box) : null;
  // A firewall on a build from before this page cannot serve it: say so here instead of opening a
  // tab that would only close again. A firewall that is merely not answering right now is left to
  // the button, which says so when pressed, since that can change while the page is open.
  const refusal = box ? openRefusal({ secured: true, software: null }, box, "firewall-logs", new Date()) : null;
  const needsUpdate = refusal?.code === "PRECONDITION_FAILED" ? refusal.message : null;
  return (
    <div className="mx-auto max-w-[1180px] px-6 pt-[30px] pb-24 md:px-9">
      <Link href="/dashboard/firewall" className="mb-4 inline-flex items-center gap-1.5 text-[13px] font-medium text-ink-2 hover:text-ink">
        <ArrowLeft className="h-[14px] w-[14px]" />
        Firewall
      </Link>
      <PageHead
        title="Firewall"
        serifAccent="logs"
        sub="What the proxy, Caddy, DNS, Tang and the firewall’s other services wrote, and its last update. Read on the firewall itself."
      />
      {/* The logs are read on the firewall, through a firewall-checked Open, not through this server. */}
      {box ? (
        <OpenFirewallLogsCard hostname={hostname} needsUpdate={needsUpdate} />
      ) : (
        <div className="rounded-xl border border-line bg-surface px-5 py-6 text-center text-[13.5px] text-ink-2">Your organization has no firewall yet.</div>
      )}
    </div>
  );
}
