"use client";

import type { ComponentProps } from "react";
import { EgressRulesList as SharedEgressRulesList } from "@controlclaw/console-ui/firewall/egress";
import { egressRuleSource } from "../lib/egress-rule-source";

/** The shared site rules list, saving through the console's procedures. */
export function EgressRulesList(props: Omit<ComponentProps<typeof SharedEgressRulesList>, "source">) {
  return <SharedEgressRulesList source={egressRuleSource} {...props} />;
}
