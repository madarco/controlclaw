import * as React from "react";
import { EmailButton, EmailFooterNote, EmailHeading, EmailLayout, EmailText } from "./_components/EmailLayout";

/** Which of the three changes happened. `reset` is an operator clearing it, not the account holder. */
export type TwoFactorChange = "enabled" | "disabled" | "reset" | "backup_codes_regenerated";

export interface TwoFactorChangedTemplateProps {
  name: string;
  change: TwoFactorChange;
  /** True when ControlClaw support did it, rather than the account holder. */
  byOperator: boolean;
  link: string;
}

const HEADLINE: Record<TwoFactorChange, string> = {
  enabled: "Two-factor sign-in is on",
  disabled: "Two-factor sign-in was turned off",
  reset: "Your two-factor sign-in was reset",
  backup_codes_regenerated: "Your backup codes were replaced",
};

/**
 * Sent whenever a second factor is turned on, turned off, or reset by an operator.
 *
 * The turn-on note is a receipt. The other two are the ones that earn their keep: turning two-factor
 * off is exactly what somebody who has stolen a session would do, and it is the only moment the real
 * account holder can catch it. So the copy for those leads with "if this was not you" rather than
 * burying it under a confirmation.
 */
export const TwoFactorChangedTemplate = ({ name, change, byOperator, link }: TwoFactorChangedTemplateProps) => {
  const title = HEADLINE[change];
  const greeting = name ? `Hi ${name},` : "Hi,";
  return (
    <EmailLayout
      preview={title}
      footer={
        <EmailFooterNote>
          {change === "enabled"
            ? "If you did not turn this on, somebody else may be in your account — reply to this email."
            : change === "backup_codes_regenerated"
              ? "If you did not do this, somebody else may be in your account — reply to this email."
              : "If you did not ask for this, somebody else may be in your account. Turn two-factor back on and reply to this email."}
        </EmailFooterNote>
      }
    >
      <EmailHeading>{title}</EmailHeading>
      <EmailText>{greeting}</EmailText>

      {change === "enabled" ? (
        <EmailText>
          From now on, signing in to ControlClaw asks for a code from your authenticator app as well as your email or password.
          Keep your backup codes somewhere you can still reach if you lose your phone — they are the only way back in without
          asking us.
        </EmailText>
      ) : null}

      {change === "disabled" ? (
        <EmailText>
          Your account no longer asks for a second factor. Anyone who has your password, or who can read your email, can now sign
          in on their own.
        </EmailText>
      ) : null}

      {change === "backup_codes_regenerated" ? (
        <EmailText>
          A new set of backup codes was generated for your account, and every code you had before stopped working. Your
          authenticator app is untouched.
        </EmailText>
      ) : null}

      {change === "reset" ? (
        <EmailText>
          {byOperator
            ? "Somebody at ControlClaw cleared the second factor on your account, which is what we do when an account holder has lost their phone and their backup codes. Your old authenticator app and backup codes no longer work."
            : "The second factor on your account was cleared. Your old authenticator app and backup codes no longer work."}{" "}
          Set it up again to put the protection back.
        </EmailText>
      ) : null}

      <EmailButton href={link}>
        {change === "enabled" || change === "backup_codes_regenerated" ? "Open security settings" : "Set up two-factor again"}
      </EmailButton>
    </EmailLayout>
  );
};

/** Turned off, the one that matters most; `previews/` has the other three changes. */
TwoFactorChangedTemplate.PreviewProps = {
  name: "Marco",
  change: "disabled",
  byOperator: false,
  link: "https://controlclaw.com/settings/security",
} satisfies TwoFactorChangedTemplateProps;

export default TwoFactorChangedTemplate;
