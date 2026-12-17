import * as React from "react";
import { EmailButton, EmailFooterNote, EmailHeading, EmailLayout } from "./_components/EmailLayout";
import { OpsFacts, OpsRelatedOrgs, type OpsFact, type OpsRelated } from "./_components/OpsFacts";

export interface OpsSignupTemplateProps {
  email: string;
  facts: OpsFact[];
  related: OpsRelated[];
  adminLink: string;
}

/**
 * Goes to the ControlClaw team, not to a customer: somebody signed up (`ops-notices.server.ts`,
 * docs/email.md). The facts are worked out by the sender, so the template only lays them out.
 */
export const OpsSignupTemplate = ({ email, facts, related, adminLink }: OpsSignupTemplateProps) => (
  <EmailLayout
    preview={`New sign-up: ${email}`}
    footer={<EmailFooterNote>Sent to OPS_NOTIFY_EMAILS (or OPS_ALERT_EMAILS) for every new user. Set OPS_NOTIFY_EMAILS=off to stop it.</EmailFooterNote>}
  >
    <EmailHeading>New sign-up: {email}</EmailHeading>
    <OpsFacts facts={facts} />
    <OpsRelatedOrgs related={related} title="Other orgs from this IP in the last 30 days" />
    <EmailButton href={adminLink}>Open in System admin</EmailButton>
  </EmailLayout>
);

OpsSignupTemplate.PreviewProps = {
  email: "jane@throwaway.example",
  facts: [
    { label: "Email", value: "jane@throwaway.example" },
    { label: "Name", value: "Jane" },
    { label: "Organization", value: "jane@throwaway.example" },
    { label: "When", value: "14 Nov 2026 10:42 UTC" },
    { label: "Signed up with", value: "Google" },
    { label: "Sign-in IP", value: "203.0.113.7" },
    { label: "Country", value: "Milan, IT" },
  ],
  related: [{ line: "bob@throwaway.example, created 12 Nov 2026: IP 203.0.113.7", link: "https://controlclaw.com/admin/organizations/org_1" }],
  adminLink: "https://controlclaw.com/admin/organizations/org_2",
} satisfies OpsSignupTemplateProps;

export default OpsSignupTemplate;
