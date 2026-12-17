import * as React from "react";
import { EmailButton, EmailFooterNote, EmailHeading, EmailLayout, EmailLink, EmailText } from "./_components/EmailLayout";

/** What the forecast says, already in words and numbers for the email (docs/features/ai-usage.md#forecast). */
export interface AiUsageForecastLine {
  /** "9M": what the month is expected to use at the current rate. */
  monthTokens: string;
  /** "5M": what the organization has this month (plan and top-ups). */
  availableTokens: string;
  /** How many days the rate is from. */
  basisDays: number;
  /** "November 22", when the tokens run out at that rate, if before the reset. */
  runsOutOn: string | null;
  /** The AI credit top-up that covers the gap, when there is one: "$25". */
  topup: string | null;
}

export interface AiUsageTemplateProps {
  organizationName: string;
  /** 80 or 100. */
  percent: number;
  /** Null on a plan whose tokens are given once (Solo): they do not reset. */
  resetsOn: string | null;
  /** Model providers, for adding a key of their own. */
  link: string;
  /** AI usage, with the top-up picked. Null when top-ups are not sold on this deployment. */
  buyLink?: string | null;
  forecast?: AiUsageForecastLine | null;
}

/** Sent when an organization has used 80% and 100% of its included AI tokens for the month. */
export const AiUsageTemplate = ({ organizationName, percent, resetsOn, link, buyLink = null, forecast = null }: AiUsageTemplateProps) => {
  const usedUp = percent >= 100;
  const title = usedUp ? "Your included AI tokens are used up" : `You've used ${percent}% of your included AI tokens`;
  const days = forecast ? (forecast.basisDays >= 6.5 ? "the last 7 days" : forecast.basisDays < 1.5 ? "the last day" : `the last ${Math.round(forecast.basisDays)} days`) : "";
  return (
    <EmailLayout
      preview={title}
      footer={
        <EmailFooterNote>
          {resetsOn ? "You get this at 80% and at 100%, once each month." : "You get this at 80% and at 100%, once each."}
          {forecast ? " The forecast is an estimate from recent use." : ""}
        </EmailFooterNote>
      }
    >
      <EmailHeading>{title}</EmailHeading>
      <EmailText style={{ marginBottom: 8 }}>
        {usedUp
          ? resetsOn
            ? `Agents in ${organizationName} that run on the included AI tokens can't answer until they reset on ${resetsOn}.`
            : `Agents in ${organizationName} that run on the included AI tokens can't answer any more. Your plan's tokens are given once, to start.`
          : resetsOn
            ? `${organizationName} has used ${percent}% of this month's included AI tokens. They reset on ${resetsOn}.`
            : `${organizationName} has used ${percent}% of its included AI tokens. Your plan's tokens are given once, to start.`}
      </EmailText>
      {forecast ? (
        <EmailText style={{ marginBottom: 8 }}>
          {resetsOn
            ? `At the rate of ${days}, this month needs about ${forecast.monthTokens} tokens. You have ${forecast.availableTokens}.`
            : `At the rate of ${days}, you would use about ${forecast.monthTokens} tokens by the end of the month. You have ${forecast.availableTokens}.`}
          {!usedUp && forecast.runsOutOn ? ` They would run out around ${forecast.runsOutOn}.` : ""}
          {forecast.topup ? ` A ${forecast.topup} AI credit top-up covers the rest of the month.` : ""}
        </EmailText>
      ) : null}
      <EmailText small>
        {buyLink
          ? "To keep going, top up AI credit: $10 buys $10 of usage at the providers' prices, it is used after your plan's tokens, and what is left carries over. Or add your own model provider key and switch your agents to it; that key is billed by its provider."
          : "To keep going, add your own model provider key and switch your agents to it. Your own key is billed by that provider, not by ControlClaw."}
      </EmailText>
      {buyLink ? (
        <>
          <EmailButton href={buyLink}>Top up AI credit</EmailButton>
          <EmailText small>
            Or <EmailLink href={link}>add your own key</EmailLink>.
          </EmailText>
        </>
      ) : (
        <EmailButton href={link}>Open model providers</EmailButton>
      )}
    </EmailLayout>
  );
};

AiUsageTemplate.PreviewProps = {
  organizationName: "Acme",
  percent: 80,
  resetsOn: "December 1",
  link: "https://controlclaw.com/org/org_acme?to=%2Fsettings%2Fai-models",
  buyLink: "https://controlclaw.com/org/org_acme?to=%2Fdashboard%2Fai-usage%3Ftopup%3D10",
  forecast: { monthTokens: "9.2M", availableTokens: "5M", basisDays: 7, runsOutOn: "November 22", topup: "$10" },
} satisfies AiUsageTemplateProps;

export default AiUsageTemplate;
