import * as React from "react";
import {
  EmailButton,
  EmailEyebrow,
  EmailFooterNote,
  EmailHeading,
  EmailLayout,
  EmailLink,
  EmailStrong,
  EmailText,
  emailColors,
} from "./_components/EmailLayout";

export interface ProblemEmailLine {
  severity: "warn" | "err";
  /** The agent's name, or null for the firewall or the whole organization. */
  agent: string | null;
  text: string;
  /** What a problem without an agent of its own affects: "Used by ops-test.", "Affects every agent." */
  scope?: string | null;
  /** Full URL of the fix, or null when there is nothing to do on the customer's side. */
  fixUrl: string | null;
  fixLabel: string | null;
}

export interface ProblemsTemplateProps {
  organizationName: string;
  /** New since the last email, or worse: errors first. */
  fresh: ProblemEmailLine[];
  /** Named in an earlier email and still open. */
  still: ProblemEmailLine[];
  link: string;
  settingsUrl: string;
}

function Line({ p }: { p: ProblemEmailLine }) {
  return (
    <EmailText style={{ marginBottom: 12 }}>
      <span style={{ fontWeight: 600, color: p.severity === "err" ? emailColors.error : emailColors.warning }}>{p.severity === "err" ? "Error" : "Warning"}</span>
      {" · "}
      {p.agent ? <EmailStrong>{p.agent}: </EmailStrong> : null}
      {p.text}
      {p.scope ? ` ${p.scope}` : null}
      {p.fixUrl ? (
        <>
          {" "}
          <EmailLink href={p.fixUrl}>{p.fixLabel ?? "Fix"}</EmailLink>
        </>
      ) : null}
    </EmailText>
  );
}

/**
 * The daily problems email (docs/features/problems.md): what went wrong with an organization's
 * agents since the last one, at most once a day, to owners and admins. It opens with the
 * organization's name, since one person can be an admin of several, and every line says which
 * agents it is about. One line per problem with a link to fix it, opened in that organization.
 * Metadata only: no error text, no message content.
 */
export const ProblemsTemplate = ({ organizationName, fresh, still, link, settingsUrl }: ProblemsTemplateProps) => {
  const title = fresh.length === 1 ? "1 thing needs your attention" : `${fresh.length} things need your attention`;
  const first = fresh[0];
  return (
    <EmailLayout
      preview={first ? `${organizationName}: ${first.agent ? `${first.agent}: ` : ""}${first.text}` : `${organizationName}: ${title}`}
      footer={
        <EmailFooterNote>
          Every owner and admin of {organizationName} gets this, at most once a day. Turn it off in{" "}
          <EmailLink href={settingsUrl} muted>
            Settings, Organization
          </EmailLink>
          .
        </EmailFooterNote>
      }
    >
      <EmailEyebrow>{organizationName}</EmailEyebrow>
      <EmailHeading>{title}</EmailHeading>
      <EmailText small style={{ marginBottom: 24 }}>
        About the agents in the {organizationName} organization on ControlClaw.
      </EmailText>
      {fresh.map((p, i) => (
        <Line key={i} p={p} />
      ))}
      {still.length > 0 ? (
        <>
          <EmailText style={{ margin: "24px 0 12px", fontWeight: 600, color: emailColors.ink }}>Still open</EmailText>
          {still.map((p, i) => (
            <Line key={i} p={p} />
          ))}
        </>
      ) : null}
      <EmailButton href={link}>Open {organizationName}</EmailButton>
    </EmailLayout>
  );
};

const sampleLink = (path: string) => `https://controlclaw.com/org/org_jhm?to=${encodeURIComponent(path)}`;

/** What `pnpm dev:email` shows. */
export const PROBLEMS_EMAIL_SAMPLE: ProblemsTemplateProps = {
  organizationName: "Acme",
  fresh: [
    {
      severity: "err",
      agent: null,
      text: "The ChatGPT sign-in accounts@example.com stopped working.",
      scope: "Used by ops-test.",
      fixUrl: sampleLink("/settings/ai-models"),
      fixLabel: "Sign in again",
    },
    {
      severity: "err",
      agent: "ops-test",
      text: "Telegram is not connected: its token was refused.",
      fixUrl: sampleLink("/dashboard/agents/vm_1#channels"),
      fixLabel: "Open Channels",
    },
    {
      severity: "warn",
      agent: null,
      text: "Notion refused the agent's last 3 calls.",
      scope: "Used by ops-test, research and sales.",
      fixUrl: sampleLink("/dashboard/integrations"),
      fixLabel: "Open Integrations",
    },
  ],
  still: [
    {
      severity: "err",
      agent: null,
      text: "The firewall stopped checking in, so your agents can’t reach the internet.",
      scope: "Affects every agent.",
      fixUrl: sampleLink("/dashboard/firewall"),
      fixLabel: "Open Firewall",
    },
  ],
  link: sampleLink("/dashboard"),
  settingsUrl: sampleLink("/settings/organization"),
};

ProblemsTemplate.PreviewProps = PROBLEMS_EMAIL_SAMPLE;

export default ProblemsTemplate;
