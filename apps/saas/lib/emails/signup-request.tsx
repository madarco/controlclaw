import * as React from "react";
import { EmailButton, EmailFooterNote, EmailHeading, EmailLayout, EmailText } from "./_components/EmailLayout";

interface SignupRequestTemplateProps {
  link: string;
  /** `agent`: an agent asked for the account. `self`: the person's own sign-up needs this link to finish. */
  source: "agent" | "self";
  /** Who asked, as the agent described itself. Untrusted: shown in quotes, never as a link. */
  requestedBy: string | null;
  /** The address already has an account: the email says so and links to sign-in instead. */
  existingAccount: boolean;
}

export const SignupRequestTemplate = ({ link, source, requestedBy, existingAccount }: SignupRequestTemplateProps) => {
  if (existingAccount) {
    return (
      <EmailLayout
        preview="You already have a ControlClaw account"
        footer={<EmailFooterNote>If you didn&apos;t ask for this, you can ignore this email. Nothing was changed.</EmailFooterNote>}
      >
        <EmailHeading>You already have an account</EmailHeading>
        <EmailText>
          Someone asked to create a ControlClaw account for this address, but it already has one. Sign in with your email
          instead.
        </EmailText>
        <EmailButton href={link}>Sign in to ControlClaw</EmailButton>
      </EmailLayout>
    );
  }
  return (
    <EmailLayout
      preview={source === "agent" ? "An agent asked to create a ControlClaw account for you" : "Finish creating your ControlClaw account"}
      footer={
        <EmailFooterNote>
          If you didn&apos;t ask for this, you can ignore this email: no account is created unless you open the link and press
          Create my account. The link expires in one hour and works once.
        </EmailFooterNote>
      }
    >
      <EmailHeading>{source === "agent" ? "An agent asked to create an account for you" : "Finish creating your account"}</EmailHeading>
      <EmailText>
        {source === "agent"
          ? requestedBy
            ? `An agent that calls itself "${requestedBy}" asked to create a ControlClaw account for this address.`
            : "An agent asked to create a ControlClaw account for this address."
          : "We couldn't confirm the sign-up from your browser, so we sent this link to make sure it is you."}{" "}
        Open the link to check the details and create the account.
      </EmailText>
      <EmailButton href={link}>Create my account</EmailButton>
    </EmailLayout>
  );
};

SignupRequestTemplate.PreviewProps = {
  link: "https://controlclaw.com/onboarding/request/preview?k=preview",
  source: "agent",
  requestedBy: "Claude",
  existingAccount: false,
} satisfies SignupRequestTemplateProps;

export default SignupRequestTemplate;
