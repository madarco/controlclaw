"use client";

import { useEgressRules as useSharedEgressRules } from "@controlclaw/console-ui/firewall/egress";
import type { EgressBoxOption, EgressRuleListItem } from "../lib/egress.schema";
import { egressRuleSource } from "../lib/egress-rule-source";

export { nextEffect } from "@controlclaw/console-ui/firewall/egress";

/** The shared site rules hook, saving through the console's procedures. */
export function useEgressRules(initial: EgressRuleListItem[], vmOptions: EgressBoxOption[], canManage: boolean, demo = false) {
  return useSharedEgressRules(egressRuleSource, initial, vmOptions, canManage, demo);
}
