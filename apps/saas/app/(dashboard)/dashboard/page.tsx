import { loadDashboardHealth } from "@/app/(health)/lib/health.server";
import { supportAddress } from "@/lib/support-address";
import { dashboardNotices } from "@/app/(health)/lib/health-rules";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { isSelfHosted } from "@/lib/runtime-env";
import { Plus } from "lucide-react";
import { getSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { event } from "@/lib/db/schema/events";
import { agentActivity } from "@/lib/db/schema/activity";
import { googleAccount } from "@/lib/db/schema/google";
import { getOrgFirewallState } from "@/app/(mitm)/lib/firewall-state.server";
import { getFirewallForgotten } from "@/app/(mitm)/lib/firewall-forgotten.server";
import { FirewallForgottenNotice } from "@/app/(mitm)/components/FirewallForgottenNotice";
import { audienceExpires } from "@/app/(google)/lib/google.schema";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { and, count, eq, desc, inArray } from "drizzle-orm";
import { loadPendingSummary, pendingWhere } from "@/app/(requests)/lib/requests.rpc";
import { runGetAgentQuota } from "@/app/(agents)/lib/agent-quota.server";
import { NewAgentTrigger } from "@/app/(agents)/components/NewAgentTrigger";
import { agentHereView, newAgentLabel } from "@/app/(vm)/lib/adopted";
import { AgentLiveCard } from "@/app/(agents)/components/AgentLiveCard";
import { NewAgentTile } from "@/app/(agents)/components/AgentsList";
import { newAgentTileNote } from "@/app/(agents)/lib/new-agent-note";
import { loadAgentLive } from "@/app/(agents)/lib/agent-live.server";
import { agentLiveStatus, EMPTY_LIVE, unreachableFrom } from "@/app/(agents)/lib/agent-live";
import { listProblems } from "@/app/(problems)/lib/problems.server";
import type { ProblemView } from "@/app/(problems)/lib/problems.schema";
import { ProblemsList } from "@/app/(problems)/components/ProblemsList";
import { setupLine } from "@/app/(agents)/components/AgentCard";
import { SetupWizard } from "@/app/(agents)/components/SetupWizard";
import { loadSetupFacts, setupSkipsFrom } from "@/app/(agents)/lib/setup-wizard.server";
import { buildSetupSteps, hasRequiredLeft, nextSetupStep } from "@/app/(agents)/lib/setup-wizard";
import type { SetupFacts } from "@/app/(agents)/lib/setup-wizard";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { agentKillBadges } from "@/app/(kill)/lib/kill-switch.server";
import { runGetIncludedAi } from "@/app/(llm)/lib/included-ai.server";
import { cookies } from "next/headers";
import { updateAvailableForMany } from "@/app/(vm)/lib/update-available.server";
import { diskLockedBadge, diskSectionHref } from "@/app/(vm)/lib/disk-badge";
import type { UpdateAvailableView } from "@/app/(vm)/lib/update-available";
import { EMPTY_GLANCE, loadAgentGlances, type AgentGlance } from "@/app/(agents)/lib/agent-glance.server";
import { hasPermission } from "@/lib/permissions";
import { Button } from "@/components/ui/button";
import { SparkStatCard } from "../components/charts";
import { AiUsageCard } from "../components/AiUsageCard";
import { OverviewRail } from "../components/OverviewRail";
import { OverviewFirewallNotice } from "../components/OverviewFirewallNotice";
import { PageHead } from "../components/PageHead";
import { ConsolePage } from "../components/ConsolePage";
import { LinkButton, StatusLine } from "../components/console-ui";
import { OverviewUpdateSlot } from "../components/OverviewUpdateSlot";

/** The rail's "Recent activity" rows. */
const FEED_SIZE = 4;

/** The overview shows a handful of agents; "View all" is the whole list. */
const OVERVIEW_AGENTS = 6;

/** One thing that is wrong and what to do about it. The redesign puts these above everything. */
type Attention = {
  tone: "warn" | "err";
  text: React.ReactNode;
  href: string;
  cta: string;
};

export default async function ConsoleOverviewPage() {
  const session = await getSession();
  const orgId = session.organizationId;

  const [vms, recentEvents, recentNetwork, includedAi, agentQuota, firewallState, google, firewallBox, forgotten, pending, pendingByVm, killed, cookieStore] =
    await Promise.all([
      // Agents only: the org's mitm box is infrastructure, not a managed agent.
      db.query.vm.findMany({
        where: and(eq(vm.organizationId, orgId), eq(vm.role, "openclaw")),
        // The last three are not shown: they are what "is there newer software" is decided from,
        // and that collapses to the badge on the card.
        columns: { id: true, name: true, status: true, zone: true, errorMessage: true, stopReason: true, provision: true, software: true, softwareAt: true, ansibleSource: true, diskState: true },
        // The human name chosen at creation, so this page calls an agent what every other page
        // calls it rather than falling back to its handle.
        with: { config: { columns: { metadata: true } } },
        orderBy: (vm, { desc }) => [desc(vm.createdAt)],
      }),
      db
        .select({
          id: event.id,
          type: event.type,
          payload: event.payload,
          createdAt: event.createdAt,
        })
        .from(event)
        .where(eq(event.organizationId, orgId))
        .orderBy(desc(event.createdAt))
        .limit(FEED_SIZE),
      // Latest proxied requests, tool calls and runs; merged with the decisions below by time.
      db
        .select({
          id: agentActivity.id,
          source: agentActivity.source,
          status: agentActivity.status,
          summary: agentActivity.summary,
          detail: agentActivity.detail,
          occurredAt: agentActivity.occurredAt,
          agentName: vm.name,
        })
        .from(agentActivity)
        .leftJoin(vm, eq(vm.id, agentActivity.vmId))
        .where(
          and(
            eq(agentActivity.organizationId, orgId),
            inArray(agentActivity.source, ["egress", "tool_action", "agent_run"]),
          ),
        )
        .orderBy(desc(agentActivity.occurredAt))
        .limit(FEED_SIZE),
      // The AI usage card: this month's included AI (owner decision 7).
      runGetIncludedAi(orgId, session.memberRole).catch((error) => {
        console.error("[overview] included AI could not be read", error);
        return null;
      }),
      runGetAgentQuota(orgId),
      getOrgFirewallState(orgId),
      // Only the one field the attention line needs: whether Google will sign this org out again.
      db.query.googleAccount.findFirst({
        where: eq(googleAccount.organizationId, orgId),
        columns: { audience: true, accountLabel: true, state: true },
      }),
      // The firewall's disk: locked, every agent waits on it, and the notice below says so.
      db.query.vm.findFirst({
        where: and(eq(vm.organizationId, orgId), eq(vm.role, "mitm")),
        columns: { id: true, diskState: true, status: true, provider: true, adoption: true },
      }),
      // What a deleted firewall took with it, until it is set up again or dismissed (T-109).
      getFirewallForgotten(orgId),
      // The rail's "Waiting for you": the newest few, so the next one is there when one is answered.
      loadPendingSummary(orgId, session.memberRole),
      db
        .select({ vmId: permissionRequest.vmId, c: count() })
        .from(permissionRequest)
        .where(pendingWhere(orgId))
        .groupBy(permissionRequest.vmId),
      agentKillBadges(orgId),
      cookies(),
    ]);
  const shown = vms.slice(0, OVERVIEW_AGENTS);
  // Members read the console; creating an agent is owner/admin work (agents.createAgent enforces it).
  const canManageAgents = hasPermission(session.memberRole, "manageAgents");
  // Included AI is ControlClaw's own credit: a self-hosted console has none, so no card for it.
  const aiUsageCard = !isSelfHosted();
  const problemsRead = listProblems(orgId).catch((error) => {
    console.error("[overview] problems could not be read", error);
    return [] as ProblemView[];
  });
  // What each agent answers with and where people reach it.
  const glancesRead = vms.length ? loadAgentGlances(orgId) : Promise.resolve(new Map<string, AgentGlance>());
  const [healthNotices, openProblems, glances, updates, live, setupFacts] = await Promise.all([
    // Firewall down or an agent unreachable: one line each, nothing when all is well (health check).
    loadDashboardHealth(orgId).then((h) => dashboardNotices(h.firewall, h.agents, h.reach, new Date())),
    // Everything else the coded checks found (docs/features/problems.md).
    problemsRead,
    glancesRead,
    // One GitHub lookup for the whole org, cached per branch. Only the boxes this page draws.
    shown.length ? updateAvailableForMany(shown) : new Map<string, UpdateAvailableView>(),
    // Requests and blocked requests, the organization's and each card's (the hourly rollup).
    loadAgentLive({ organizationId: orgId, vmIds: shown.map((v) => v.id), memberRole: session.memberRole }),
    // The setup wizard: what is left to set up on each running agent, for whoever sets agents up.
    canManageAgents && vms.some((v) => v.status === "running")
      ? Promise.all([problemsRead, glancesRead])
          .then(([problems, g]) => loadSetupFacts(orgId, { problems, glances: g }))
          .catch((error) => {
            console.error("[overview] setup steps could not be read", error);
            return [] as SetupFacts[];
          })
      : ([] as SetupFacts[]),
  ]);
  // Agents with a required step left and a step not skipped in this browser. The wizard shows the
  // first; the header counts them, so it never speaks of steps the page does not offer.
  const setupSkips = setupSkipsFrom(cookieStore, setupFacts.map((f) => f.vmId));
  const toSetUp = setupFacts.filter((f) => {
    const steps = buildSetupSteps(f);
    return hasRequiredLeft(steps) && !!nextSetupStep(steps, new Set(setupSkips[f.vmId].map((s) => s.id)));
  });
  const unreachable = unreachableFrom(healthNotices);
  // The live lines above say the firewall is down or an agent unreachable sooner (90 s, not five
  // minutes): the list leaves out what they already say.
  const firewallNoticed = healthNotices.some((n) => n.subject === null);
  const problems = openProblems.filter(
    (p) => !(p.kind === "firewall_down" && firewallNoticed) && !(p.kind === "agent_unreachable" && p.vmId && unreachable.has(p.vmId)),
  );
  const withProblem = new Set(problems.filter((p) => p.severity === "err" && p.vmId).map((p) => p.vmId!));
  const pendingFor = new Map(pendingByVm.map((p) => [p.vmId, Number(p.c)]));

  const feed = [
    ...recentEvents,
    ...recentNetwork.map((r) => ({
      id: r.id,
      type: r.source === "egress" ? "egress" : r.source === "agent_run" ? "run" : "tool",
      payload: {
        status: r.status,
        summary: r.summary,
        statusCode: (r.detail as { statusCode?: number } | null)?.statusCode,
        toolName: (r.detail as { toolName?: string } | null)?.toolName,
        name: r.agentName,
      },
      createdAt: r.occurredAt,
    })),
  ]
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .slice(0, FEED_SIZE);

  const runningCount = vms.filter((v) => v.status === "running").length;
  const setupOf = (v: (typeof vms)[number]) => (v.provision ? { stage: v.provision.stage, task: v.provision.task ?? null, at: v.provision.at } : null);
  // Counted the way the cards decide their red border, so the header and the cards agree.
  const helpCount = vms.filter(
    (v) =>
      agentLiveStatus({
        status: v.status,
        killSwitch: killed.get(v.id),
        stopReason: v.stopReason,
        support: supportAddress(),
        unreachable: unreachable.has(v.id),
        problem: withProblem.has(v.id),
        setupFailed: setupLine({ status: v.status, setup: setupOf(v), errorMessage: v.errorMessage })?.tone === "block",
      }).needsHelp,
  ).length;
  const canManageFirewall = hasPermission(session.memberRole, "manageFirewall");
  const canManageIntegrations = hasPermission(session.memberRole, "manageIntegrations");
  const canResolve = hasPermission(session.memberRole, "resolvePermissionRequest");
  const egress = live.org;

  const attention: Attention[] = [];
  for (const broken of vms.filter((v) => v.status === "error")) {
    attention.push({
      tone: "err",
      text: (
        <>
          <b>{broken.config?.metadata?.displayName || broken.name}</b>{" "}
          {broken.errorMessage || "couldn’t be set up."}
        </>
      ),
      href: `/dashboard/agents/${broken.id}`,
      cta: "Open agent",
    });
  }
  for (const notice of healthNotices) {
    attention.push({
      tone: "err",
      text: notice.subject ? (
        <>
          <b>{notice.subject}</b> {notice.text}
        </>
      ) : (
        notice.text
      ),
      href: notice.vmId ? `/dashboard/agents/${notice.vmId}#doctor` : "/dashboard/firewall",
      cta: notice.vmId ? "Open Doctor" : "Open firewall",
    });
  }
  // An organization that runs its own firewall adds agents it runs (byoc.md): one answer for every Add button.
  const adoptedOrg = firewallBox?.provider === "adopted";
  const adoptedHere = adoptedOrg ? agentHereView(firewallBox?.adoption?.install, (await import("@/app/(vm)/lib/adopt.server")).consoleUrl()) : null;
  if (firewallBox && diskLockedBadge(firewallBox.diskState)) {
    attention.push({
      tone: "err",
      text: (
        <>
          The <b>firewall’s disk is locked</b>, so every agent is waiting for it.
        </>
      ),
      href: diskSectionHref({ id: firewallBox.id, role: "mitm" }),
      cta: "Unlock",
    });
  }
  if (firewallState === "inactive" && canManageFirewall) {
    attention.push({
      tone: "warn",
      text: (
        <>
          Your agents run <b>without the firewall</b>, so nothing they send out is checked or logged.
        </>
      ),
      href: "/dashboard/firewall",
      cta: "Open firewall",
    });
  }
  if (google && google.state === "active" && audienceExpires(google.audience) && canManageIntegrations) {
    attention.push({
      tone: "warn",
      text: (
        <>
          <b>Google</b> signs {google.accountLabel ?? "your account"} out every 7 days until you
          publish your Google app.
        </>
      ),
      href: "/dashboard/integrations/google",
      cta: "See how to fix",
    });
  }

  return (
    <ConsolePage className="max-w-[1360px]">
      <PageHead
        title="Welcome back"
        sub={
          vms.length === 0 ? (
            "Your agents and the firewall that protects them, in one place."
          ) : (
            <>
              {runningCount === 1 ? "1 agent running." : `${runningCount} agents running.`}
              {helpCount > 0 ? (
                <span className="text-block-fg"> {helpCount === 1 ? "1 needs your help." : `${helpCount} need your help.`}</span>
              ) : null}
              {toSetUp.length > 0 ? (toSetUp.length === 1 ? " 1 needs more setup." : ` ${toSetUp.length} need more setup.`) : null}
            </>
          )
        }
        actions={
          canManageAgents ? (
            <NewAgentTrigger initialQuota={agentQuota} adopted={adoptedOrg} here={adoptedHere}>
              <Button variant="brand" className="h-[38px] gap-[7px] rounded-[10px] px-[15px]">
                <Plus className="h-[15px] w-[15px]" />
                {newAgentLabel(adoptedOrg)}
              </Button>
            </NewAgentTrigger>
          ) : null
        }
      />

      {toSetUp.length > 0 ? (
        <SetupWizard
          agents={toSetUp}
          skipped={setupSkips}
          canMark={!!session.memberRole && mayApply(session.memberRole)}
          className="mb-[18px]"
        />
      ) : null}

      {forgotten && canManageFirewall ? (
        <div className="mb-3">
          <FirewallForgottenNotice view={forgotten} canDismiss />
        </div>
      ) : null}

      {problems.length > 0 ? (
        <div className="mb-[18px]">
          <ProblemsList problems={problems} />
        </div>
      ) : null}

      {attention.length > 0 ? (
        <div className="mb-[18px] flex flex-col gap-3" data-testid="overview-attention">
          {attention.map((a, i) => (
            <StatusLine
              key={i}
              tone={a.tone}
              right={
                <Button asChild variant="outline" size="sm">
                  <Link href={a.href}>{a.cta}</Link>
                </Button>
              }
            >
              {a.text}
            </StatusLine>
          ))}
        </div>
      ) : null}

      <div className="@container/page">
        <div className="grid grid-cols-1 items-start gap-[18px] @3xl/page:grid-cols-[minmax(0,1fr)_260px] @3xl/page:gap-3.5 @5xl/page:grid-cols-[minmax(0,1fr)_300px] @5xl/page:gap-[18px]">
        <div className="@container/main min-w-0">
          <div className={cn("mb-3.5 grid grid-cols-1 gap-3", aiUsageCard ? "@2xl/main:grid-cols-3" : "@2xl/main:grid-cols-2")}>
            {/* Today against yesterday to the same time, and the last 24 hours by hour. */}
            <SparkStatCard
              label="Requests today"
              series={egress.hourly.map((h) => h.total)}
              hours={egress.hourly.map((h) => h.hour)}
              today={egress.today.total}
              yesterday={egress.yesterday.total}
              data-testid="overview-requests"
            />
            <SparkStatCard
              label="Blocked today"
              tone="block"
              chart="bars"
              upIsBad
              series={egress.hourly.map((h) => h.blocked)}
              hours={egress.hourly.map((h) => h.hour)}
              today={egress.today.blocked}
              yesterday={egress.yesterday.blocked}
              data-testid="overview-blocked"
            />
            {aiUsageCard ? <AiUsageCard view={includedAi} /> : null}
          </div>

          {vms.length > 0 || canManageAgents ? (
            <div data-testid="overview-agents" data-tour="overview-agents">
              <div className="mt-[22px] mb-3">
                <h2 className="text-[17px] font-semibold tracking-[-0.015em] text-ink">Agents</h2>
                <p className="mt-[3px] text-[13.5px] text-ink-2">Each one on its own machine, behind the firewall</p>
              </div>
              {/* Updates and automatic updates, in one line of fixed height that is always there, so
                  the cards never move under it. Drawn only for a reader who may update everything. */}
              {vms.length > 0 ? <OverviewUpdateSlot /> : null}
              <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,250px),1fr))] gap-3.5">
                {shown.map((v) => {
                  const glance = glances.get(v.id) ?? EMPTY_GLANCE;
                  return (
                    <AgentLiveCard
                      key={v.id}
                      vm={{
                        id: v.id,
                        name: v.name,
                        displayName: v.config?.metadata?.displayName ?? null,
                        status: v.status,
                        errorMessage: v.errorMessage,
                        setup: setupOf(v),
                        model: glance.model,
                        modelApplying: glance.modelApplying,
                        channels: glance.channels,
                        pendingRequests: pendingFor.get(v.id) ?? 0,
                        updateAvailable: updates.get(v.id)?.state === "available",
                        diskLocked: diskLockedBadge(v.diskState),
                        killSwitch: killed.get(v.id) ?? null,
                        stopReason: v.stopReason,
                      }}
                      live={live.byVm.get(v.id) ?? EMPTY_LIVE}
                      unreachable={unreachable.has(v.id)}
                      problem={withProblem.has(v.id)}
                      canManage={canManageAgents}
                    />
                  );
                })}
                {canManageAgents ? (
                  <NewAgentTrigger initialQuota={agentQuota} adopted={adoptedOrg} here={adoptedHere}>
                    <NewAgentTile note={newAgentTileNote(agentQuota)} adopted={adoptedOrg} />
                  </NewAgentTrigger>
                ) : null}
              </div>
              {vms.length > OVERVIEW_AGENTS ? (
                <div className="mt-3">
                  <LinkButton href="/dashboard/agents" data-testid="overview-agents-all">
                    View all {vms.length} agents →
                  </LinkButton>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* After the agents on a phone: they are what the page is about. */}
        <div className="flex flex-col gap-3.5">
          <OverviewRail initialRequests={pending.items} initialCount={pending.count} activity={feed} canResolve={canResolve} />
          <OverviewFirewallNotice state={firewallBox?.status === "off" ? "stopped" : firewallState} canManage={canManageFirewall} />
        </div>
      </div>
      </div>
    </ConsolePage>
  );
}
