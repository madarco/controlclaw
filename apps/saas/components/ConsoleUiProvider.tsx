"use client";

import NextLink from "next/link";
import { LinkProvider } from "@controlclaw/console-ui/lib/link";
import { ApiProvider, type ConsoleApi } from "@controlclaw/console-ui/lib/api";
import { RoutesProvider } from "@controlclaw/console-ui/lib/routes";
import { PageHelpProvider } from "@controlclaw/console-ui/kit/PageHead";
import { orpc } from "@/lib/orpc.client";
import type { BrainModelId } from "@/app/(brain)/lib/brain-models";
import { egressRuleSource } from "@/app/(mitm)/lib/egress-rule-source";
import { SAAS_ROUTES } from "@/app/(mitm)/lib/firewall-hrefs";
import { PageHelpButton } from "@/app/(tour)/components/PageHelp";

/**
 * What the shared views (`@controlclaw/console-ui`) read and change in the console: the oRPC
 * procedures. Named one by one, because the client is a proxy with no keys to spread.
 */
const consoleApi: ConsoleApi = {
  firewall: orpc.firewall,
  firewallUpdate: orpc.firewallUpdate,
  firewallStats: orpc.firewallStats,
  ruleMetrics: orpc.ruleMetrics,
  egress: orpc.egress,
  egressRules: egressRuleSource,
  exit: orpc.exit,
  exitAllowance: orpc.exitAllowance,
  channels: orpc.channels,
  vm: orpc.vm,
  integrations: orpc.integrations,
  mcpServers: orpc.mcpServers,
  security: orpc.security,
  contentRules: orpc.contentRules,
  appRules: orpc.appRules,
  autoApprove: orpc.autoApprove,
  emailRules: orpc.emailRules,
  brain: {
    overview: (input) => orpc.brain.overview(input),
    connect: (input) => orpc.brain.connect(input),
    disconnect: (input) => orpc.brain.disconnect(input),
    // The model is checked against the console's list on the server.
    setModel: (input) => orpc.brain.setModel(input as { model: BrainModelId }),
    setCapture: (input) => orpc.brain.setCapture(input),
    getChange: (input) => orpc.brain.change(input),
    confirm: (input) => orpc.brain.confirm(input),
    cancel: (input) => orpc.brain.cancel(input),
  },
};

/** The shared views' data, routes, links (`next/link`) and the tour's "?" in their page heads. */
export function ConsoleUiProvider({ children }: { children: React.ReactNode }) {
  return (
    <LinkProvider component={NextLink}>
      <ApiProvider api={consoleApi}>
        <RoutesProvider routes={SAAS_ROUTES}>
          <PageHelpProvider help={<PageHelpButton />}>{children}</PageHelpProvider>
        </RoutesProvider>
      </ApiProvider>
    </LinkProvider>
  );
}
