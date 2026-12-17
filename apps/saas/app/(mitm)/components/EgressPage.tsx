import { requirePagePermission } from "@/lib/page-guard";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { hasPermission } from "@/lib/permissions";
import { loadEgressRules, loadRuleBoxes } from "../lib/egress-rules.server";
import { loadExitAllowanceView } from "../lib/exit-allowance.server";
import { getOpenExitChange, loadExitView } from "../lib/exit.server";
import { EgressPageView } from "./EgressPageView";

export default async function EgressPage() {
  const session = await requirePagePermission("manageEgressRules");

  const [initial, vmOptions, exitAllowance, exit, exitChange] = await Promise.all([
    loadEgressRules(session.organizationId),
    loadRuleBoxes(session.organizationId),
    loadExitAllowanceView(session.organizationId, session.memberRole),
    loadExitView(session.organizationId, session.memberRole),
    getOpenExitChange(session.organizationId),
  ]);

  return (
    <ConsolePage>
      <EgressPageView
        rules={initial}
        vmOptions={vmOptions}
        canManage={hasPermission(session.memberRole, "manageEgressRules")}
        exit={exit}
        exitChange={exitChange}
        allowance={exitAllowance}
      />
    </ConsolePage>
  );
}
