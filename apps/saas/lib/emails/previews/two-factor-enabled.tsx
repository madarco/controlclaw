import * as React from "react";
import { TwoFactorChangedTemplate, type TwoFactorChangedTemplateProps } from "../two-factor-changed";

/** Preview only (`pnpm dev:email`). Two-factor turned on. */
const TwoFactorEnabled = (props: TwoFactorChangedTemplateProps) => <TwoFactorChangedTemplate {...props} />;

TwoFactorEnabled.PreviewProps = { ...TwoFactorChangedTemplate.PreviewProps, change: "enabled" } satisfies TwoFactorChangedTemplateProps;

export default TwoFactorEnabled;
