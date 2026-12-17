import { asc, eq } from "drizzle-orm";
import { requirePagePermission } from "@/lib/page-guard";
import { db } from "@/lib/db";
import { securityRule } from "@/lib/db/schema/permissions";
import { hasPermission } from "@/lib/permissions";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { emailMailboxes } from "@/app/(email)/lib/email-rules.server";
import { loadEgressRules, loadRuleBoxes } from "@/app/(mitm)/lib/egress-rules.server";
import { loadExitView } from "@/app/(mitm)/lib/exit.server";
import { loadEgressAiView } from "@/app/(mitm)/lib/egress-ai.server";
import { deriveCondFromMatchers } from "../lib/security-engine";
import { loadAppOptions } from "../lib/app-rules.server";
import { findOrgMitmBox } from "@/app/(mitm)/lib/firewall-commands.server";
import { keepsAutoApprove, loadAutoApproveCopy } from "@/app/(mitm)/lib/auto-approve.server";
import type { RuleEffect, SecurityRuleListItem } from "../lib/security.schema";
import { isSecurityTab } from "../lib/security-rules-list";
import { SecurityRulesView } from "./SecurityRulesView";

/**
 * Security rules: every rule in one list (docs/features/security-rules.md). The website rules load
 * here, and the Auto approve rules where ControlClaw keeps them, with the connected apps the
 * Integrations rules name; the Messages, Email and Integrations rules, and the Auto approve rules of
 * a firewall that keeps them, are read from the firewall by the page.
 */
export default async function SecurityPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const type = typeof params.type === "string" && isSecurityTab(params.type) ? params.type : null;
  const agent = typeof params.agent === "string" ? params.agent : null;
  // From the Firewall page's Most used rules and Security rules section: a rule to open, or the tab's add dialog.
  const rule = typeof params.rule === "string" ? params.rule : null;
  const isNew = params.new === "1";
  const session = await requirePagePermission("manageSecurityRules");
  const canManageWebsites = hasPermission(session.memberRole, "manageEgressRules");

  // A firewall that keeps the Auto approve rules is where the page reads them; the table is then
  // the console's copy of its list.
  // Three states, so not `autoApproveKeeper`: no firewall, one that keeps the rules, an older one.
  const [firewall, copy] = await Promise.all([findOrgMitmBox(session.organizationId), loadAutoApproveCopy(session.organizationId)]);
  const autoKept = !firewall ? "console" : keepsAutoApprove(firewall, copy) ? "firewall" : "old";
  const [rules, websites, boxes, exit, mailboxes, ai, apps] = await Promise.all([
    autoKept === "firewall"
      ? Promise.resolve([])
      : db
          .select()
          .from(securityRule)
          .where(eq(securityRule.organizationId, session.organizationId))
          .orderBy(asc(securityRule.priority), asc(securityRule.createdAt)),
    canManageWebsites ? loadEgressRules(session.organizationId) : Promise.resolve([]),
    loadRuleBoxes(session.organizationId),
    loadExitView(session.organizationId, session.memberRole),
    // The email rules need a mailbox (an AgentMail inbox, or Google with Gmail); without one the
    // page says where to add one.
    emailMailboxes(session),
    loadEgressAiView(session.organizationId, session.memberRole),
    loadAppOptions(session.organizationId),
  ]);

  const auto: SecurityRuleListItem[] = rules.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    condDisplay: r.condDisplay,
    cond: r.condDisplay ?? deriveCondFromMatchers(r.kinds, r.titleLike, r.vmId, r.titleMatch),
    enabled: r.enabled,
    locked: r.locked,
    priority: r.priority,
    kinds: r.kinds,
    titleLike: r.titleLike,
    titleMatch: r.titleMatch === "exact" ? "exact" : "contains",
    vmId: r.vmId,
    effect: r.effect as RuleEffect,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));

  return (
    <ConsolePage>
      <SecurityRulesView
        auto={auto}
        autoKept={autoKept}
        websites={websites}
        boxes={boxes}
        mailboxes={mailboxes}
        apps={apps}
        canManage={hasPermission(session.memberRole, "manageSecurityRules")}
        canManageWebsites={canManageWebsites}
        initialType={type}
        initialAgent={agent}
        initialRule={rule}
        initialNew={isNew}
        exit={{ configured: exit.configured, country: exit.country ?? null, supportsCountry: exit.supportsCountry }}
        ai={ai.hasFirewall ? ai : null}
      />
    </ConsolePage>
  );
}
