import * as React from "react";
import { EmailButton, EmailFooterNote, EmailHeading, EmailLayout, EmailText } from "./_components/EmailLayout";

export interface WelcomeTemplateProps {
  name?: string;
  /** The agent's display name, or its hostname when it has none. */
  agentName: string;
  /** The agent's page in the console, through `orgLink` so it opens in the right organization. */
  link: string;
  /** "22 November 2026" when the plan is in its free trial; absent otherwise. */
  trialEndsOn?: string;
}

/**
 * The welcome email, sent once per organization when the agent created in onboarding is running
 * (`app/(vm)/lib/agent-ready-welcome.server.ts`). Nothing is sent at sign-up besides the
 * verification email, so someone who closed the tab while the agent was being set up gets a link
 * back to it here.
 */
export const WelcomeTemplate = ({ name, agentName, link, trialEndsOn }: WelcomeTemplateProps) => (
  <EmailLayout
    preview={`${agentName} is running. Connect a channel to talk to it.`}
    footer={<EmailFooterNote>You get this once, when your organization&apos;s first agent is ready. Replies to this address aren&apos;t monitored.</EmailFooterNote>}
  >
    <EmailHeading>{agentName} is ready</EmailHeading>
    <EmailText>
      Welcome to ControlClaw{name ? `, ${name}` : ""}. We run OpenClaw agents for you, each on its own server, behind a firewall
      that checks everything the agent sends and receives.
    </EmailText>
    <EmailText>
      Next, connect a channel such as Telegram, Slack or WhatsApp so you can message {agentName} there. You&apos;ll find them on
      the agent&apos;s Channels tab.
    </EmailText>
    {trialEndsOn ? (
      <EmailText small>
        Your free trial ends on {trialEndsOn}. After that your card is charged, unless you cancel in Billing first.
      </EmailText>
    ) : null}
    <EmailButton href={link}>Open {agentName}</EmailButton>
  </EmailLayout>
);

WelcomeTemplate.PreviewProps = {
  name: "Ada",
  agentName: "Support Assistant",
  link: "https://controlclaw.com/org/org_ada?to=%2Fdashboard%2Fagents%2Fvm_ada",
  trialEndsOn: "22 November 2026",
} satisfies WelcomeTemplateProps;

export default WelcomeTemplate;
