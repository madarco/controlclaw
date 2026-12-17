import * as React from "react";
import { GatewayCreditTemplate, type GatewayCreditTemplateProps } from "../gateway-credit";

/** Preview only (`pnpm dev:email`). No credit left: every included-tokens call is refused. */
const GatewayCreditEmpty = (props: GatewayCreditTemplateProps) => <GatewayCreditTemplate {...props} />;

GatewayCreditEmpty.PreviewProps = { ...GatewayCreditTemplate.PreviewProps, level: "empty", balanceUsd: 0, refusals: 37 } satisfies GatewayCreditTemplateProps;

export default GatewayCreditEmpty;
