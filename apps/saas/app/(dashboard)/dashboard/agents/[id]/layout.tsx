import { and, eq } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { ConsoleCrumb } from "@/app/(dashboard)/components/ConsoleCrumb";
import { agentDisplayName } from "@/app/(agents)/lib/agent-label";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { agentTailscale } from "@/lib/db/schema/tailscale";
import { isSelfHosted } from "@/lib/runtime-env";
import { LOCAL_SUFFIX } from "@/app/(vm)/lib/docker/front-proxy";
import { tailnetOrigin } from "@/app/(vm)/lib/docker/console-tailnet";
import { PagesTrustCheck } from "@/app/(vm)/components/PagesTrustCheck";
import { requestOnConsoleMachine } from "@/lib/console-browser.server";

/**
 * Every page under one agent: puts the agent's name in the header breadcrumb. The pages do their
 * own access checks and 404s; an agent this organization does not have just gets no crumb here.
 */
export default async function AgentLayout({ children, params }: { children: React.ReactNode; params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await getSession();
  const agent = await db.query.vm.findFirst({
    where: and(eq(vm.id, id), eq(vm.organizationId, session.organizationId), eq(vm.role, "openclaw")),
    columns: { name: true, transportName: true, domainSuffix: true },
    with: { config: { columns: { metadata: true } } },
  });
  const label = agent ? agentDisplayName(agent) : null;
  // A self-hosted console's `.localhost` agent: does this browser trust the pages CA? The cloud never
  // has `.localhost` agents and is never self-hosted, so it renders nothing here.
  const host = agent && isSelfHosted() ? agentHostname(agent) : null;
  // Only for a browser on the console's own machine: another device's `.localhost` is that device.
  const local = host?.endsWith(`.${LOCAL_SUFFIX}`) && (await requestOnConsoleMachine()) ? host : null;
  const ts = local
    ? await db.query.agentTailscale.findFirst({ where: and(eq(agentTailscale.vmId, id), eq(agentTailscale.organizationId, session.organizationId)), columns: { state: true, serve: true, tailnetName: true } })
    : null;
  const tailnetUrl = ts?.state === "joined" && ts.serve ? tailnetOrigin(ts.tailnetName) : null;
  return (
    <>
      {label ? <ConsoleCrumb label={label} href={`/dashboard/agents/${id}`} /> : null}
      {local ? <PagesTrustCheck host={local} tailnetUrl={tailnetUrl} /> : null}
      {children}
    </>
  );
}
