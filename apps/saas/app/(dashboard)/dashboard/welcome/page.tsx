import { redirect } from "next/navigation";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { FirstAgent } from "@/app/(vm)/components/FirstAgent";
import { runGetAgentQuota } from "@/app/(agents)/lib/agent-quota.server";
import { listDockerHosts } from "@/app/(vm)/lib/docker/docker-hosts.server";
import { privateCallbackEnabled } from "@/app/(vm)/lib/docker/console-private";
import { getSession } from "@/lib/auth";
import { hasPermission } from "@/lib/permissions";
import { firstAgentOffered } from "@/lib/self-hosted/first-agent.server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { consoleTailnetOrigin } from "@/lib/console-browser";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { LOCAL_SUFFIX } from "@/app/(vm)/lib/docker/front-proxy";
import { PagesTrustCheck } from "@/app/(vm)/components/PagesTrustCheck";
import { requestOnConsoleMachine } from "@/lib/console-browser.server";
import { agentTailscale } from "@/lib/db/schema/tailscale";
import { tailnetOrigin } from "@/app/(vm)/lib/docker/console-tailnet";

/**
 * The first run's last page (docs/features/self-hosted.md, First run): This machine as setup left
 * it, and New agent opened on it. Only on a console in its container, for someone who can create
 * agents; anyone else goes to the console.
 */
export default async function WelcomePage() {
  const session = await getSession();
  if (!firstAgentOffered() || !hasPermission(session.memberRole, "manageAgents")) redirect("/dashboard");
  const [quota, hosts] = await Promise.all([runGetAgentQuota(session.organizationId), listDockerHosts(session.organizationId)]);
  const host = hosts.find((h) => h.kind === "local") ?? null;
  // An agent made already (someone back on this page): this browser is asked whether it opens its
  // `.localhost` name. Before the first agent there is nothing to ask, and the page says what to do.
  // Only for a browser on the console's own machine: another device's `.localhost` is that device.
  const agent = (await requestOnConsoleMachine())
    ? await db.query.vm.findFirst({
        where: and(eq(vm.organizationId, session.organizationId), eq(vm.role, "openclaw"), eq(vm.domainSuffix, LOCAL_SUFFIX)),
        columns: { id: true, name: true, transportName: true, domainSuffix: true },
      })
    : undefined;
  const ts = agent
    ? await db.query.agentTailscale.findFirst({ where: and(eq(agentTailscale.vmId, agent.id), eq(agentTailscale.organizationId, session.organizationId)), columns: { state: true, serve: true, tailnetName: true } })
    : null;
  const tailnet = consoleTailnetOrigin();
  return (
    <ConsolePage data-testid="welcome-page">
      {agent ? <PagesTrustCheck host={agentHostname(agent)} tailnetUrl={ts?.state === "joined" && ts.serve ? tailnetOrigin(ts.tailnetName) : null} /> : null}
      <FirstAgent host={host} quota={quota} nothingPublic={privateCallbackEnabled()} tailnetSuffix={tailnet ? new URL(tailnet).hostname.split(".").slice(1).join(".") : null} />
    </ConsolePage>
  );
}
