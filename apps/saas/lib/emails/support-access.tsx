import * as React from "react";
import { EmailButton, EmailFooterNote, EmailHeading, EmailLayout, EmailStrong, EmailText } from "./_components/EmailLayout";

export interface SupportAccessTemplateProps {
  organizationName: string;
  /** Which box, by the name the customer gave it. */
  boxName: string;
  /** "an agent" or "your firewall" — a session sees different things on each. */
  boxKind: "agent" | "firewall";
  /** Already formatted, e.g. "2026-09-22 14:02 UTC". */
  at: string;
  /** When the grant ends, already formatted. */
  endsAt: string;
  /** The customer's own note from when they granted it. */
  note: string | null;
  link: string;
}

/**
 * Sent to every owner the moment a ControlClaw operator takes the key for a rescue session.
 *
 * The grant was already confirmed with a code, so this is not asking for permission — it is the
 * receipt. It exists because "you said yes three days ago" and "somebody is on your box now" are
 * different facts, and only the second one is worth interrupting someone for.
 */
export const SupportAccessTemplate = ({ organizationName, boxName, boxKind, at, endsAt, note, link }: SupportAccessTemplateProps) => {
  const title = `ControlClaw support accessed ${boxName}`;
  return (
    <EmailLayout
      preview={title}
      footer={
        <EmailFooterNote>
          Every owner of {organizationName} gets this. If you did not expect it, close the access from the console and reply to this
          email.
        </EmailFooterNote>
      }
    >
      <EmailHeading>{title}</EmailHeading>
      <EmailText>
        Somebody at ControlClaw opened a shell on <EmailStrong>{boxName}</EmailStrong> at <EmailStrong>{at}</EmailStrong>, using the
        access {organizationName} granted with a confirmation code.
        {boxKind === "firewall"
          ? " This is the box that holds your channel tokens, your model provider keys and the certificate your agents trust, so treat the session as a read of all of them."
          : " A session on an agent box can read and change everything on that machine, including whatever that agent is signed in to."}
      </EmailText>
      {note ? (
        <EmailText>
          The reason given when it was granted: <EmailStrong>{note}</EmailStrong>
        </EmailText>
      ) : null}
      <EmailText>
        It ends by itself at <EmailStrong>{endsAt}</EmailStrong> — the box shuts the door on its own timer, so nothing has to
        remember to. You can end it sooner from the console, and every login shows up on your Activity page.
      </EmailText>
      <EmailButton href={link}>Open shell access</EmailButton>
    </EmailLayout>
  );
};

SupportAccessTemplate.PreviewProps = {
  organizationName: "Acme",
  boxName: "marcobot",
  boxKind: "agent",
  at: "2026-11-07 14:02 UTC",
  endsAt: "2026-11-08 14:00 UTC",
  note: "The agent stopped answering after the last update.",
  link: "https://controlclaw.com/org/org_acme?to=%2Fdashboard%2Fagents%2Fvm_1",
} satisfies SupportAccessTemplateProps;

export default SupportAccessTemplate;
