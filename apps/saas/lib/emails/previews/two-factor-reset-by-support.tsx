import * as React from "react";
import { TwoFactorChangedTemplate, type TwoFactorChangedTemplateProps } from "../two-factor-changed";

/** Preview only (`pnpm dev:email`). Two-factor cleared by ControlClaw support. */
const TwoFactorResetBySupport = (props: TwoFactorChangedTemplateProps) => <TwoFactorChangedTemplate {...props} />;

TwoFactorResetBySupport.PreviewProps = { ...TwoFactorChangedTemplate.PreviewProps, change: "reset", byOperator: true } satisfies TwoFactorChangedTemplateProps;

export default TwoFactorResetBySupport;
