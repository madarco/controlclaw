import * as React from "react";
import { EmailButton, EmailFooterNote, EmailHeading, EmailLayout, EmailText } from "./_components/EmailLayout";

interface ResetPasswordTemplateProps {
  link: string;
}

/** The "Forgot password?" email (docs/features/sign-in.md, "Forgot password"). */
export const ResetPasswordTemplate = ({ link }: ResetPasswordTemplateProps) => (
  <EmailLayout
    preview="Set a new password for ControlClaw"
    footer={<EmailFooterNote>If you didn&apos;t ask for this, ignore this email. Your password stays as it is. The link expires in an hour.</EmailFooterNote>}
  >
    <EmailHeading>Set a new password</EmailHeading>
    <EmailText>
      Someone asked to reset the password of the ControlClaw account for this address. Open the link to choose a new one. It
      works once and expires in an hour. Setting a new password signs out every device.
    </EmailText>
    <EmailButton href={link}>Set a new password</EmailButton>
  </EmailLayout>
);

ResetPasswordTemplate.PreviewProps = {
  link: "https://controlclaw.com/api/auth/reset-password/preview?callbackURL=%2Flogin%2Freset-password",
} satisfies ResetPasswordTemplateProps;

export default ResetPasswordTemplate;
