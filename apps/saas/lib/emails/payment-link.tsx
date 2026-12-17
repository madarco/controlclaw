import * as React from "react";
import { EmailButton, EmailFooterNote, EmailHeading, EmailLayout, EmailText } from "./_components/EmailLayout";

export interface PaymentLinkTemplateProps {
  organizationName: string;
  /** "$19.00". */
  amount: string;
  /** Stripe's page for the invoice, where a card can be added and the invoice paid. */
  link: string;
}

/**
 * Sent by a system owner from an organization's admin page when a payment failed: Stripe's page for
 * the open invoice, where the customer pays it with another card (docs/features/admin-panel.md).
 */
export const PaymentLinkTemplate = ({ organizationName, amount, link }: PaymentLinkTemplateProps) => (
  <EmailLayout preview={`${organizationName}: pay the open invoice of ${amount}.`} footer={<EmailFooterNote>Sent by ControlClaw support.</EmailFooterNote>}>
    <EmailHeading>A payment did not go through</EmailHeading>
    <EmailText style={{ marginBottom: 8 }}>
      The last payment for {organizationName} ({amount}) failed. You can pay it with another card on this page.
    </EmailText>
    <EmailText small>If you have questions, reply to this email.</EmailText>
    <EmailButton href={link}>Pay the invoice</EmailButton>
  </EmailLayout>
);

PaymentLinkTemplate.PreviewProps = {
  organizationName: "Acme",
  amount: "$19.00",
  link: "https://invoice.stripe.com/i/acct_123/test_abc",
} satisfies PaymentLinkTemplateProps;

export default PaymentLinkTemplate;
