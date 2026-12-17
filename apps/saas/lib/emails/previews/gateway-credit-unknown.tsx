import * as React from "react";
import { GatewayCreditTemplate, type GatewayCreditTemplateProps } from "../gateway-credit";

/** Preview only (`pnpm dev:email`). The balance could not be read. */
const GatewayCreditUnknown = (props: GatewayCreditTemplateProps) => <GatewayCreditTemplate {...props} />;

GatewayCreditUnknown.PreviewProps = {
  ...GatewayCreditTemplate.PreviewProps,
  level: "unknown",
  balanceUsd: null,
  detail: "The balance has been unreadable for 360 minutes (13 attempts). Last error: 401 Unauthorized",
} satisfies GatewayCreditTemplateProps;

export default GatewayCreditUnknown;
