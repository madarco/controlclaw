import * as React from "react";
import { EmailFooterNote, EmailHeading, EmailLayout, EmailStrong, EmailText, emailColors } from "./_components/EmailLayout";

export interface ContactMessageTemplateProps {
  name: string;
  email: string;
  company?: string;
  topic: string;
  agents?: string;
  /** The visitor's own text, shown as plain text: React escapes it, and line breaks are kept. */
  message: string;
}

/**
 * A message from the public contact form (`/contact`), sent to the contact address (`CONTACT_EMAIL`) with
 * Reply-To set to the visitor, so a reply goes straight to them. Everything the visitor typed is
 * rendered as text, never as HTML.
 */
export const ContactMessageTemplate = ({ name, email, company, topic, agents, message }: ContactMessageTemplateProps) => (
  <EmailLayout
    preview={`${topic} from ${name}`}
    footer={<EmailFooterNote>Sent from the contact form on controlclaw.com. Reply to this email to answer {name}.</EmailFooterNote>}
  >
    <EmailHeading>
      {topic} from {name}
    </EmailHeading>
    <EmailText small style={{ margin: "0 0 4px" }}>
      From <EmailStrong>{name}</EmailStrong> &lt;{email}&gt;
    </EmailText>
    {company ? (
      <EmailText small style={{ margin: "0 0 4px" }}>
        Company: <EmailStrong>{company}</EmailStrong>
      </EmailText>
    ) : null}
    {agents ? (
      <EmailText small style={{ margin: "0 0 4px" }}>
        Agents they plan to run: <EmailStrong>{agents}</EmailStrong>
      </EmailText>
    ) : null}
    <EmailText
      style={{
        whiteSpace: "pre-wrap",
        wordBreak: "break-word",
        margin: "20px 0 0",
        padding: "16px",
        backgroundColor: emailColors.page,
        borderRadius: 8,
        color: emailColors.ink,
      }}
    >
      {message}
    </EmailText>
  </EmailLayout>
);

ContactMessageTemplate.PreviewProps = {
  name: "Ada Lovelace",
  email: "ada@example.com",
  company: "Analytical Engines Ltd",
  topic: "Teams & pricing",
  agents: "6–20",
  message:
    "We run support for three product lines and want one agent per line.\n\nCan each agent have its own Telegram bot, and can we see what each one sent? <b>This should show as text.</b>",
} satisfies ContactMessageTemplateProps;

export default ContactMessageTemplate;
