import * as React from "react";
import { EmailButton, EmailFooterNote, EmailHeading, EmailLayout, EmailText, emailColors } from "./_components/EmailLayout";

/** Who a host belongs to, from public registries (docs/plans/ai-log-review-agent.md). */
export interface AiFindingHostOwner {
  host: string;
  /** e.g. "Hetzner Online GmbH" */
  owner: string | null;
  /** e.g. "AS24940 HETZNER-AS" */
  asn: string | null;
  country: string | null;
}

/** What the investigation made of a finding, as the email says it. */
export type AiFindingCheck = "confirmed" | "uncertain" | "dismissed_kept" | "not_investigated" | "failed";

export interface AiFindingLine {
  severity: "low" | "medium" | "high";
  /** The kind of problem, e.g. "Data leaving the box". */
  kind: string;
  agent: string | null;
  hosts: string[];
  /** The hosts' owners, when they were looked up. Never a path or anything from inside a request. */
  owners?: AiFindingHostOwner[];
  check?: AiFindingCheck;
}

export interface AiFindingsTemplateProps {
  organizationName: string;
  findings: AiFindingLine[];
  /** Findings in this email that are not listed (past the first five). */
  more: number;
  link: string;
  /** Why this person gets it, in the footer. */
  why: string;
}

const CHECK: Record<AiFindingCheck, string> = {
  confirmed: "Confirmed by the investigation",
  uncertain: "The investigation could not rule it out",
  dismissed_kept: "The investigation found it harmless, but it is sent because of a refused request or a raw address",
  not_investigated: "Not investigated",
  failed: "The investigation did not finish",
};

function ownerLine(o: AiFindingHostOwner): string | null {
  const parts = [o.owner, o.asn, o.country].filter((x): x is string => !!x);
  return parts.length ? `${o.host}: ${parts.join(", ")}` : null;
}

const SEVERITY: Record<AiFindingLine["severity"], string> = { low: "Low", medium: "Medium", high: "High" };
const SEVERITY_COLOR: Record<AiFindingLine["severity"], string> = { low: emailColors.ink, medium: emailColors.warning, high: emailColors.error };

/**
 * Sent when AI Log Review posts findings at or above the org's Notify from, covering every such
 * finding since the last email; low findings are never in it (docs/plans/ai-log-review-split.md).
 * Metadata only: severity, kind, agent and hosts, who owns each host (owner, AS, country, from
 * public registries) and what the investigation concluded. Never the model's sentence, the
 * investigation's summary (it is written from the paths) or a path
 * (docs/plans/ai-log-review-agent.md).
 */
export const AiFindingsTemplate = ({ organizationName, findings, more, link, why }: AiFindingsTemplateProps) => {
  const count = findings.length + more;
  const title = count === 1 ? "AI Log Review found something" : `AI Log Review found ${count} things`;
  return (
    <EmailLayout
      preview={`${title} in ${organizationName}'s agent traffic`}
      footer={<EmailFooterNote>{why} Change who is told, and from which severity, in AI Log Review on the Firewall page.</EmailFooterNote>}
    >
      <EmailHeading>{title}</EmailHeading>
      <EmailText>The firewall&apos;s AI looked over your agents&apos; traffic and flagged this. Nothing was stopped.</EmailText>
      {findings.map((f, i) => (
        <EmailText key={i} style={{ marginBottom: 8 }}>
          <b style={{ color: SEVERITY_COLOR[f.severity], fontWeight: 600 }}>{SEVERITY[f.severity]}</b> · {f.kind}
          {f.agent ? ` · ${f.agent}` : ""}
          {f.hosts.length ? ` · ${f.hosts.slice(0, 3).join(", ")}${f.hosts.length > 3 ? ` +${f.hosts.length - 3}` : ""}` : ""}
          {(f.owners ?? []).slice(0, 3).map(ownerLine).filter(Boolean).map((line, j) => (
            <React.Fragment key={j}>
              <br />
              <span style={{ color: emailColors.muted, fontSize: 13 }}>{line}</span>
            </React.Fragment>
          ))}
          {f.check ? (
            <>
              <br />
              <span style={{ color: emailColors.muted, fontSize: 13 }}>{CHECK[f.check]}</span>
            </>
          ) : null}
        </EmailText>
      ))}
      {more > 0 ? (
        <EmailText small style={{ marginBottom: 8 }}>
          and {more} more.
        </EmailText>
      ) : null}
      <EmailButton href={link}>See the findings</EmailButton>
    </EmailLayout>
  );
};

AiFindingsTemplate.PreviewProps = {
  organizationName: "Acme",
  findings: [
    {
      severity: "high",
      kind: "Possible data exfiltration",
      agent: "ops-test",
      hosts: ["paste.example.net"],
      owners: [{ host: "paste.example.net", owner: "Cloudflare, Inc.", asn: "AS13335 CLOUDFLARENET", country: "US" }],
      check: "confirmed",
    },
    {
      severity: "medium",
      kind: "Unusual destination",
      agent: "research",
      hosts: ["api.unknown-cdn.io", "203.0.113.7", "files.example.org", "s3.example.com"],
      owners: [
        { host: "api.unknown-cdn.io", owner: null, asn: null, country: null },
        { host: "203.0.113.7", owner: "Hetzner Online GmbH", asn: "AS24940 HETZNER-AS", country: "DE" },
      ],
      check: "uncertain",
    },
    { severity: "medium", kind: "Credential misuse", agent: null, hosts: ["api.notion.com"], check: "not_investigated" },
  ],
  more: 2,
  link: "https://controlclaw.com/org/org_jhm?to=%2Fdashboard%2Factivity",
  why: "Every owner and admin of Acme gets this.",
} satisfies AiFindingsTemplateProps;

export default AiFindingsTemplate;
