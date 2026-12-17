import type { ConsoleRoutes } from "@controlclaw/console-ui/lib/routes";
import { EMAIL_RULES_HREF } from "@/app/(email)/components/EmailRulesLink";
import { newRuleHref, ruleHref } from "@/app/(security)/lib/rule-metrics";

/** The console's routes for every shared view (`RoutesProvider`, in `ConsoleUiProvider`). */
export const SAAS_ROUTES: ConsoleRoutes = {
  activity: "/dashboard/activity",
  internet: "/dashboard/internet",
  security: "/dashboard/security",
  emailRules: EMAIL_RULES_HREF,
  channels: "/dashboard/inbound",
  aiKeys: "/settings/ai-models",
  webhooks: "/dashboard/internet#webhooks",
  teamChat: "/dashboard/team-chat",
  backups: "/settings/backups",
  brain: "/dashboard/brain",
  agent: (vmId) => `/dashboard/agents/${vmId}`,
  firewall: "/dashboard/firewall",
  firewallLogs: "/dashboard/firewall/logs",
  aiFirewall: "/dashboard/security?type=settings#ai-firewall",
  agentMailIntegration: "/dashboard/integrations/agentmail",
  googleIntegration: "/dashboard/integrations/google",
  agentIntegrations: (vmId) => `/dashboard/agents/${vmId}/integrations`,
  rule: ruleHref,
  newRule: newRuleHref,
};
