import * as React from "react";
import { TwoFactorChangedTemplate, type TwoFactorChangedTemplateProps } from "../two-factor-changed";

/** Preview only (`pnpm dev:email`). New backup codes. */
const TwoFactorBackupCodes = (props: TwoFactorChangedTemplateProps) => <TwoFactorChangedTemplate {...props} />;

TwoFactorBackupCodes.PreviewProps = { ...TwoFactorChangedTemplate.PreviewProps, change: "backup_codes_regenerated" } satisfies TwoFactorChangedTemplateProps;

export default TwoFactorBackupCodes;
