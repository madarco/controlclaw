import * as React from "react";
import { EmailButton, EmailCode, EmailFooterNote, EmailHeading, EmailLayout, EmailText } from "./_components/EmailLayout";

interface FirewallRestoreTemplateProps {
  organizationName: string;
  /** Who asked for it: a name, or the email address if they have not set one. */
  actor: string;
  /** When the backup being put back was taken, already formatted. */
  backupTakenAt: string;
  /** The backup-key fingerprint of the firewall being replaced. */
  replacingFingerprint: string;
  link: string;
}

/**
 * Sent to every owner when somebody asks for the organisation's firewall to be put back from one of
 * its own backups. It is the one operation that replaces the keys to every channel token, every
 * model key and the certificate authority the agents trust — so it is worth an email even though
 * only an owner could have started it, and even though the console already says so.
 */
export const FirewallRestoreTemplate = ({ organizationName, actor, backupTakenAt, replacingFingerprint, link }: FirewallRestoreTemplateProps) => {
  const title = "Your firewall is being put back from a backup";
  return (
    <EmailLayout
      preview={title}
      footer={<EmailFooterNote>Every owner of {organizationName} gets this. Nobody else can start it.</EmailFooterNote>}
    >
      <EmailHeading>{title}</EmailHeading>
      <EmailText>
        {actor} asked for {organizationName}&apos;s firewall to be put back from its backup of {backupTakenAt}. It takes a few
        minutes, and when it finishes the firewall is the one it was before it was rebuilt: the same channel tokens, the same
        model keys and the same certificate authority.
      </EmailText>
      <EmailText>
        The key it is replacing is <EmailCode>{replacingFingerprint}</EmailCode>. If you did not expect this, open your backup
        settings now and check the fingerprint against the one your firewall prints on its serial console.
      </EmailText>
      <EmailButton href={link}>Open backup settings</EmailButton>
    </EmailLayout>
  );
};

FirewallRestoreTemplate.PreviewProps = {
  organizationName: "Acme",
  actor: "Marco",
  backupTakenAt: "2026-11-06 02:00 UTC",
  replacingFingerprint: "9c41-ab02-f7d1-e6b0",
  link: "https://controlclaw.com/org/org_acme?to=%2Fsettings%2Fbackups",
} satisfies FirewallRestoreTemplateProps;

export default FirewallRestoreTemplate;
