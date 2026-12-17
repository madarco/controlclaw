import * as React from "react";
import { WelcomeTemplate, type WelcomeTemplateProps } from "../welcome";

/** Preview only (`pnpm dev:email`). A plan that is not in its free trial, and an owner with no name. */
const WelcomeNoTrial = (props: WelcomeTemplateProps) => <WelcomeTemplate {...props} />;

WelcomeNoTrial.PreviewProps = { ...WelcomeTemplate.PreviewProps, name: undefined, trialEndsOn: undefined } satisfies WelcomeTemplateProps;

export default WelcomeNoTrial;
