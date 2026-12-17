import * as React from "react";
import { EmailButton, EmailFooterNote, EmailHeading, EmailLayout, EmailText } from "./_components/EmailLayout";

interface VerifyEmailTemplateProps {
  link: string;
}

export const VerifyEmailTemplate = ({ link }: VerifyEmailTemplateProps) => (
  <EmailLayout
    preview="Verify your email for ControlClaw"
    footer={<EmailFooterNote>If you didn&apos;t create a ControlClaw account, you can safely ignore this email.</EmailFooterNote>}
  >
    <EmailHeading>Verify your email</EmailHeading>
    <EmailText>Confirm this email address belongs to you so we can secure your ControlClaw account.</EmailText>
    <EmailButton href={link}>Verify email</EmailButton>
  </EmailLayout>
);

VerifyEmailTemplate.PreviewProps = {
  link: "https://controlclaw.com/api/auth/verify-email?token=preview",
} satisfies VerifyEmailTemplateProps;

export default VerifyEmailTemplate;
