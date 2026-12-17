import type { EgressRuleSource } from "@controlclaw/console-ui/firewall/egress";
import { orpc } from "@/lib/orpc.client";

/** The site rules in the console: the egress procedures. */
export const egressRuleSource: EgressRuleSource = {
  create: (input) => orpc.egress.createEgressRule(input),
  update: (input) => orpc.egress.updateEgressRule(input),
  remove: (input) => orpc.egress.deleteEgressRule(input),
  cycle: (input) => orpc.egress.cycleEgressRuleEffect(input),
};
