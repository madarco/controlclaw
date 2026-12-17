import * as React from "react";
import { getRoleDescription, getRoleDisplayName, toMemberRole } from "@/lib/permissions";
import { EmailButton, EmailCode, EmailFooterNote, EmailHeading, EmailLayout, EmailStrong, EmailText } from "./_components/EmailLayout";

interface InvitationTemplateProps {
  link: string;
  /**
   * The invitation's key, the part of the link after `#key=` (lib/invitation-key.server.ts). Shown
   * as text too, for a mail gateway that drops that part of the link: the invitation page has a
   * field to paste it.
   */
  code?: string | null;
  role: string;
  organizationName: string;
  inviterName?: string | null;
}

export const InvitationTemplate = ({ link, code, role, organizationName, inviterName }: InvitationTemplateProps) => {
  const memberRole = toMemberRole(role);
  return (
    <EmailLayout
      preview={`You've been invited to join ${organizationName} on ControlClaw`}
      footer={
        <EmailFooterNote>
          Sign in with this email address to accept — or create an account if you don&apos;t have one yet. The invitation
          expires in 7 days. If you didn&apos;t expect it, you can safely ignore this message.
        </EmailFooterNote>
      }
    >
      <EmailHeading>Join {organizationName}</EmailHeading>
      <EmailText style={{ marginBottom: 8 }}>
        {inviterName ? `${inviterName} invited you` : "You've been invited"} to join <EmailStrong>{organizationName}</EmailStrong> on
        ControlClaw as a <EmailStrong>{getRoleDisplayName(memberRole)}</EmailStrong>.
      </EmailText>
      <EmailText small>{getRoleDescription(memberRole)}.</EmailText>
      <EmailButton href={link}>Accept invitation</EmailButton>
      {code ? (
        <EmailText small style={{ marginTop: 16 }}>
          If the page asks for a code, paste this one: <EmailCode>{code}</EmailCode>
        </EmailText>
      ) : null}
    </EmailLayout>
  );
};

InvitationTemplate.PreviewProps = {
  link: "https://controlclaw.com/invite/inv_preview#key=preview-key",
  code: "preview-key",
  role: "admin",
  organizationName: "Acme",
  inviterName: "Dana",
} satisfies InvitationTemplateProps;

export default InvitationTemplate;
