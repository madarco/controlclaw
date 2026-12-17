import * as React from "react";
import { EmailButton, EmailFooterNote, EmailHeading, EmailLayout, EmailText } from "./_components/EmailLayout";

export interface PlanEndingTemplateProps {
  organizationName: string;
  /** 7, 3 or 1. */
  daysLeft: number;
  /** "14 November at 10:00 UTC". */
  stopsAt: string;
  link: string;
}

/**
 * The three warnings before an organization's paid time ends (7, 3 and 1 day before): the free
 * months ending, or a plan or trial canceled at the end of its period. Sent by the expiry
 * sweep (`app/(payments)/lib/billing-expiry.server.ts`), once each.
 */
export const PlanEndingTemplate = ({ organizationName, daysLeft, stopsAt, link }: PlanEndingTemplateProps) => {
  const title = daysLeft === 1 ? "Your agents stop tomorrow" : `Your agents stop in ${daysLeft} days`;
  return (
    <EmailLayout preview={`${organizationName}: ${title.toLowerCase()} unless a plan is paid for.`} footer={<EmailFooterNote>You get this 7 days, 3 days and 1 day before the end, once each.</EmailFooterNote>}>
      <EmailHeading>{title}</EmailHeading>
      <EmailText style={{ marginBottom: 8 }}>
        The paid time for {organizationName} ends on {stopsAt}. Then your agents stop.
      </EmailText>
      <EmailText small>
        Nothing is deleted: your agents, their files and your backups stay. Add a card and choose a plan, and everything starts again.
      </EmailText>
      <EmailButton href={link}>Open billing</EmailButton>
    </EmailLayout>
  );
};

PlanEndingTemplate.PreviewProps = {
  organizationName: "Acme",
  daysLeft: 7,
  stopsAt: "14 November at 10:00 UTC",
  link: "https://controlclaw.com/org/org_acme?to=%2Fsettings%2Fbilling",
} satisfies PlanEndingTemplateProps;

export default PlanEndingTemplate;
