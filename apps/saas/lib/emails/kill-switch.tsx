import * as React from "react";
import { EmailButton, EmailFooterNote, EmailHeading, EmailLayout, EmailText } from "./_components/EmailLayout";

export interface KillSwitchTemplateProps {
  organizationName: string;
  /** Who pressed it: a name, or the email address if they have not set one. */
  actor: string;
  scope: "org" | "agent";
  /** The agent's name on a single-agent stop; null org-wide. */
  agentName: string | null;
  /** How many agents were cut off. */
  stoppedCount: number;
  link: string;
}

/**
 * Sent to every owner when the kill switch is turned on
 * (`apps/saas/docs/features/kill-switch.md`).
 *
 * It goes out even though the console already says so, and even though only somebody with access
 * could have pressed it, because that is the point: the one thing an owner needs to hear about
 * out of band is somebody cutting their agents off — whether that somebody is a colleague acting
 * on a real incident, or an attacker who got into an account.
 *
 * There is deliberately no email for turning it back ON again — that needs a confirmation code on
 * a channel, which already reaches a person.
 */
export const KillSwitchTemplate = ({ organizationName, actor, scope, agentName, stoppedCount, link }: KillSwitchTemplateProps) => {
  const title = scope === "org" ? `${organizationName}'s agents have been stopped` : `${agentName} has been stopped`;
  const what =
    scope === "org"
      ? `${stoppedCount === 1 ? "Your agent is" : `All ${stoppedCount} of your agents are`} cut off`
      : `${agentName} is cut off`;
  return (
    <EmailLayout
      preview={title}
      footer={
        <EmailFooterNote>
          Every owner of {organizationName} gets this. If you were not expecting it, treat it as an incident: change your password,
          check who has access, and leave the stop on while you do.
        </EmailFooterNote>
      }
    >
      <EmailHeading>{title}</EmailHeading>
      <EmailText>
        {actor} turned on the emergency stop. {what}: no model calls, no web, and nothing on any connected channel. OpenClaw has
        been stopped, and anything that was waiting for someone to approve it has been turned down.
      </EmailText>
      <EmailText>
        The machines themselves are still running, so nothing is lost and you can still look at what happened. Turning the stop
        back off needs a six-digit code on one of your connected channels, which one agent is briefly started to send.
      </EmailText>
      <EmailButton href={link}>Open your agents</EmailButton>
    </EmailLayout>
  );
};

/** The org-wide stop; `previews/kill-switch-agent.tsx` shows a single agent. */
KillSwitchTemplate.PreviewProps = {
  organizationName: "Acme",
  actor: "Dana",
  scope: "org",
  agentName: null,
  stoppedCount: 3,
  link: "https://controlclaw.com/org/org_acme?to=%2Fdashboard",
} satisfies KillSwitchTemplateProps;

export default KillSwitchTemplate;
