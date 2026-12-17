import * as React from "react";
import { EmailButton, EmailFooterNote, EmailHeading, EmailLayout, EmailText } from "./_components/EmailLayout";

export interface GatewayCreditTemplateProps {
  /**
   * `low` = under the threshold, `empty` = nothing left and every call is being refused,
   * `unknown` = we have not been able to read the balance for hours.
   */
  level: "low" | "empty" | "unknown";
  balanceUsd: number | null;
  thresholdUsd: number;
  /** Which deployment noticed (`production`, `preview`, a developer's laptop). */
  environment: string;
  /** How many refusals firewalls have reported since the balance was last healthy. */
  refusals: number;
  topUpUrl: string;
  /** Why the balance could not be read, on an `unknown` alert. */
  detail?: string;
}

const usd = (n: number | null) => (n === null ? "an unknown amount" : `$${n.toFixed(2)}`);

/**
 * Goes to ops, not to a customer: ControlClaw's own prepaid credit at the Vercel AI Gateway is
 * low, gone, or unreadable. At zero, every organization on the included AI tokens stops answering
 * at once; unreadable usually means the admin token expired, which stops key management too.
 */
export const GatewayCreditTemplate = ({ level, balanceUsd, thresholdUsd, environment, refusals, topUpUrl, detail }: GatewayCreditTemplateProps) => {
  const empty = level === "empty";
  const unreadable = level === "unknown";
  const title = unreadable ? "AI Gateway balance cannot be read" : empty ? "AI Gateway credit is gone — included AI is down" : "AI Gateway credit is running low";
  return (
    <EmailLayout
      preview={`${title} (${usd(balanceUsd)} left, ${environment})`}
      footer={<EmailFooterNote>Sent at most once a day while the balance stays this low, and straight away when it changes for the worse.</EmailFooterNote>}
    >
      <EmailHeading>{title}</EmailHeading>
      <EmailText style={{ marginBottom: 8 }}>
        {unreadable
          ? "ControlClaw has not been able to read the AI Gateway balance for hours. The same token creates and re-budgets every organization's key, so that is probably stuck too. Check AI_GATEWAY_ADMIN_TOKEN first: an access token has an expiry date."
          : empty
            ? `The AI Gateway team behind Included AI has ${usd(balanceUsd)} left. Every included-tokens call from every agent is being refused with a billing error until it is topped up.`
            : `The AI Gateway team behind Included AI is down to ${usd(balanceUsd)}, under the ${usd(thresholdUsd)} mark. Nothing is broken yet.`}
      </EmailText>
      {detail ? (
        <EmailText small style={{ marginBottom: 8 }}>
          {detail}
        </EmailText>
      ) : null}
      {refusals > 0 ? (
        <EmailText small style={{ marginBottom: 8 }}>
          Firewalls have reported {refusals} refused call{refusals === 1 ? "" : "s"} since the balance was last healthy.
        </EmailText>
      ) : null}
      <EmailText small>
        Environment: {environment}. Customers with their own provider keys are unaffected; their agents never touch this balance.
      </EmailText>
      <EmailButton href={topUpUrl}>{unreadable ? "Open the gateway" : "Top up the gateway"}</EmailButton>
    </EmailLayout>
  );
};

/** The low-balance alert; `previews/` has the empty and unreadable ones. */
GatewayCreditTemplate.PreviewProps = {
  level: "low",
  balanceUsd: 42.5,
  thresholdUsd: 100,
  environment: "production",
  refusals: 0,
  topUpUrl: `https://vercel.com/d?to=${encodeURIComponent("/[team]/~/ai-gateway/credits")}`,
} satisfies GatewayCreditTemplateProps;

export default GatewayCreditTemplate;
