import * as React from "react";
import { EmailButton, EmailFooterNote, EmailHeading, EmailLayout, EmailText } from "./_components/EmailLayout";

interface MagicLinkTemplateProps {
  link: string;
}

export const MagicLinkTemplate = ({ link }: MagicLinkTemplateProps) => (
  <EmailLayout
    preview="Your login link for ControlClaw"
    footer={<EmailFooterNote>If you didn&apos;t request this email, you can safely ignore it. The link will expire in 10 minutes.</EmailFooterNote>}
  >
    <EmailHeading>Welcome to ControlClaw</EmailHeading>
    <EmailText>
      Click the button below to sign in to your account. This link will expire in 10 minutes and can only be used once.
    </EmailText>
    <EmailButton href={link}>Sign in to ControlClaw</EmailButton>
  </EmailLayout>
);

MagicLinkTemplate.PreviewProps = {
  link: "https://controlclaw.com/api/auth/magic-link/verify?token=preview",
} satisfies MagicLinkTemplateProps;

export default MagicLinkTemplate;
