import * as React from "react";
import { AiFindingsTemplate, type AiFindingsTemplateProps } from "../ai-findings";

/** Preview only (`pnpm dev:email`). A single finding, and the footer for a reader chosen by name. */
const AiFindingsOne = (props: AiFindingsTemplateProps) => <AiFindingsTemplate {...props} />;

AiFindingsOne.PreviewProps = {
  ...AiFindingsTemplate.PreviewProps,
  findings: [
    {
      severity: "high",
      kind: "Data leaving the box",
      agent: "ops-test",
      hosts: ["203.0.113.20"],
      owners: [{ host: "203.0.113.20", owner: "Hetzner Online GmbH", asn: "AS24940 HETZNER-AS", country: "DE" }],
      check: "dismissed_kept",
    },
  ],
  more: 0,
  why: "You were chosen to get emails about findings for Acme.",
} satisfies AiFindingsTemplateProps;

export default AiFindingsOne;
