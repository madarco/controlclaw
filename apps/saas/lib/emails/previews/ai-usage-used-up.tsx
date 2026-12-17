import * as React from "react";
import { AiUsageTemplate, type AiUsageTemplateProps } from "../ai-usage";

/** Preview only (`pnpm dev:email`). At 100%: the included AI tokens are used up. */
const AiUsageUsedUp = (props: AiUsageTemplateProps) => <AiUsageTemplate {...props} />;

AiUsageUsedUp.PreviewProps = { ...AiUsageTemplate.PreviewProps, percent: 100 } satisfies AiUsageTemplateProps;

export default AiUsageUsedUp;
