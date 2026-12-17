import * as React from "react";
import { EmailButton, EmailFooterNote, EmailHeading, EmailLayout, EmailLink, EmailText } from "./_components/EmailLayout";
import { OpsFacts, OpsRelatedOrgs, type OpsFact, type OpsRelated } from "./_components/OpsFacts";

export interface OpsAgentCreatedTemplateProps {
  agentName: string;
  orgName: string;
  facts: OpsFact[];
  related: OpsRelated[];
  agentLink: string;
  orgLink: string;
}

/**
 * Goes to the ControlClaw team, not to a customer: a customer created an agent
 * (`ops-notices.server.ts`, docs/email.md). The facts are worked out by the sender.
 */
export const OpsAgentCreatedTemplate = ({ agentName, orgName, facts, related, agentLink, orgLink }: OpsAgentCreatedTemplateProps) => (
  <EmailLayout
    preview={`New agent: ${agentName} (${orgName})`}
    footer={<EmailFooterNote>Sent to OPS_NOTIFY_EMAILS (or OPS_ALERT_EMAILS) for every agent a customer creates. Set OPS_NOTIFY_EMAILS=off to stop it.</EmailFooterNote>}
  >
    <EmailHeading>
      New agent: {agentName} ({orgName})
    </EmailHeading>
    <OpsFacts facts={facts} />
    <OpsRelatedOrgs related={related} title="Other orgs from the same sign-in IP (last 30 days) or trial card" />
    <EmailButton href={agentLink}>Open the agent in System admin</EmailButton>
    <EmailText small style={{ margin: "12px 0 0" }}>
      <EmailLink href={orgLink}>Open the organization</EmailLink>
    </EmailText>
  </EmailLayout>
);

OpsAgentCreatedTemplate.PreviewProps = {
  agentName: "Sales Scout",
  orgName: "Acme",
  facts: [
    { label: "Agent", value: "Sales Scout (sales-scout)" },
    { label: "Size", value: "Standard" },
    { label: "Region", value: "Nuremberg, Germany" },
    { label: "Organization", value: "Acme" },
    { label: "Owner", value: "jane@acme.example" },
    { label: "Plan", value: "Starter" },
    { label: "State", value: "Trial until 28 Nov 2026" },
    { label: "Trial card", value: "Also used by another org", warn: true },
    { label: "Agents in org", value: "1" },
    { label: "When", value: "14 Nov 2026 10:42 UTC" },
  ],
  related: [{ line: "bob@throwaway.example, created 12 Nov 2026: trial card, IP 203.0.113.7", link: "https://controlclaw.com/admin/organizations/org_1" }],
  agentLink: "https://controlclaw.com/admin/agents/vm_1",
  orgLink: "https://controlclaw.com/admin/organizations/org_2",
} satisfies OpsAgentCreatedTemplateProps;

export default OpsAgentCreatedTemplate;
