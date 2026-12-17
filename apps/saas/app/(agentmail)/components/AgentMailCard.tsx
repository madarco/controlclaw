import { OfficialCard } from "@/app/(integrations)/components/OfficialCard";
import { agentMailStatusLine } from "../lib/agentmail.schema";
import type { AgentMailView } from "../lib/agentmail.server";

/** An account exists, in whatever state: the card offers Manage rather than Set up. */
export function agentMailSetUp(mail: Pick<AgentMailView, "account">): boolean {
  return !!mail.account && mail.account.status !== "disconnected";
}

/** Set up and working: the card's Connected pill and the page's "N of 4 connected". */
export function agentMailConnected(mail: Pick<AgentMailView, "account" | "inboxes">): boolean {
  return agentMailSetUp(mail) && agentMailStatusLine(mail).tone === "allow";
}

/**
 * The AgentMail card on the Integrations page. Like the Google and Drive cards it owns nothing: it
 * says where AgentMail stands and opens `/dashboard/integrations/agentmail`.
 */
export function AgentMailCard({ mail }: { mail: Pick<AgentMailView, "account" | "inboxes"> & { agents?: AgentMailView["agents"] } }) {
  const line = agentMailStatusLine(mail);
  const set = agentMailSetUp(mail);
  const addresses = mail.inboxes.filter((i) => i.vmId).map((i) => i.address);
  const withInbox = new Set(mail.inboxes.map((i) => i.vmId).filter(Boolean));

  return (
    <OfficialCard
      href="/dashboard/integrations/agentmail"
      data-testid="agentmail-card"
      name="AgentMail"
      tag="An inbox per agent"
      mark="@"
      color="#7c4dff"
      setUp={set}
      connected={agentMailConnected(mail)}
      can={["Its own address", "Replies in the thread", "Rules for who it emails"]}
      status={line}
      account={addresses.join(" · ")}
      accountTestId="agentmail-card-inboxes"
      hint="Give each agent its own email address. It replies in the same thread."
      agents={(mail.agents ?? []).filter((a) => withInbox.has(a.id))}
    />
  );
}
