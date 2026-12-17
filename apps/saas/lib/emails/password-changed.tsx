import * as React from "react";
import { EmailButton, EmailFooterNote, EmailHeading, EmailLayout, EmailText } from "./_components/EmailLayout";

/** How the password changed: from Settings with the old one, set where there was none, or by the reset email. */
export type PasswordChange = "changed" | "set" | "reset";

export interface PasswordChangedTemplateProps {
  name: string;
  change: PasswordChange;
  link: string;
}

const HEADLINE: Record<PasswordChange, string> = {
  changed: "Your password was changed",
  set: "A password was set on your account",
  reset: "Your password was reset",
};

/** Sent after every password change, so the account holder learns of one they did not make. */
export const PasswordChangedTemplate = ({ name, change, link }: PasswordChangedTemplateProps) => {
  const title = HEADLINE[change];
  return (
    <EmailLayout
      preview={title}
      footer={<EmailFooterNote>If you didn&apos;t do this, someone else may be in your account. Reset your password and reply to this email.</EmailFooterNote>}
    >
      <EmailHeading>{title}</EmailHeading>
      <EmailText>{name ? `Hi ${name},` : "Hi,"}</EmailText>
      <EmailText>
        {change === "set"
          ? "Your ControlClaw account now has a password. You can sign in with it as well as with an email link."
          : change === "reset"
            ? "The password of your ControlClaw account was set again from the reset email. Every device was signed out."
            : "The password of your ControlClaw account was changed in Settings. Other devices were signed out."}
      </EmailText>
      <EmailButton href={link}>Open security settings</EmailButton>
    </EmailLayout>
  );
};

PasswordChangedTemplate.PreviewProps = {
  name: "Marco",
  change: "changed",
  link: "https://controlclaw.com/settings/security",
} satisfies PasswordChangedTemplateProps;

export default PasswordChangedTemplate;
