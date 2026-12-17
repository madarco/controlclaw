import * as React from "react";
import { SupportAccessTemplate, type SupportAccessTemplateProps } from "../support-access";

/** Preview only (`pnpm dev:email`). A session on the firewall, granted without a note. */
const SupportAccessFirewall = (props: SupportAccessTemplateProps) => <SupportAccessTemplate {...props} />;

SupportAccessFirewall.PreviewProps = { ...SupportAccessTemplate.PreviewProps, boxName: "Acme firewall", boxKind: "firewall", note: null } satisfies SupportAccessTemplateProps;

export default SupportAccessFirewall;
