import { dockerPagesProblem } from "@/app/(vm)/lib/docker/pages-state.server";
import "server-only";
import { supportAddress } from "@/lib/support-address";
import { and, count, eq, ne } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { pendingWhere } from "@/app/(requests)/lib/requests.rpc";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { updateAvailableFor } from "@/app/(vm)/lib/update-available.server";
import { softwareView } from "@/app/(vm)/lib/software.schema";
import { devBuildOf } from "@/app/(vm)/lib/ansible-source";
import { user } from "@/lib/db/schema/auth";
import { agentKillSwitch } from "@/lib/db/schema/kill-switch";
import { STOPPED_STATES } from "@/app/(kill)/lib/kill-switch.server";
import { agentHostname, agentPagesOrigin, handleCertificatePending } from "./agent-domain";
import type { AgentSettingsView } from "./agent-settings.schema";
import { adoptedAgentView, adoptedAvailable, adoptedUpdateCode, firewallRelease, firewallReportsRelease } from "@/app/(vm)/lib/adopted";
import { adoptedReleaseVersion } from "@/app/(vm)/lib/adopted-release.server";
import { adoptedReach, consoleUrl } from "@/app/(vm)/lib/adopt.server";
import { machineInfoFor } from "@/app/(vm)/lib/machine-info.server";
import { tailnetPagesNames } from "@/app/(tailscale)/lib/tailnet-pages.server";

/**
 * Header facts for `/dashboard/agents/[id]`. The Channels and Model sections load through their
 * own module loaders; this one only owns what the header and the danger zone show.
 *
 * Scoped to the caller's organization and to `role = "openclaw"`: the org's mitm box is
 * infrastructure and has no settings page.
 */
export async function runGetAgentSettings(
  organizationId: string,
  vmId: string,
  memberRole: string,
): Promise<AgentSettingsView> {
  const row = await db.query.vm.findFirst({
    where: and(
      eq(vm.id, vmId),
      eq(vm.organizationId, organizationId),
      eq(vm.role, "openclaw"),
      ne(vm.status, "deleting"),
    ),
    columns: {
      id: true,
      name: true,
      domainSuffix: true, transportName: true, handleCertificateReadyAt: true,
      provider: true, adoption: true, agentAddr: true, docker: true, dockerHostId: true,
      status: true,
      secured: true,
      ansibleSource: true,
      ramGb: true,
      diskGb: true,
      internalZone: true,
      zone: true,
      serverType: true,
      ipv4: true,
      errorMessage: true,
      stopReason: true,
      provision: true,
      createdAt: true,
      software: true,
      softwareAt: true,
    },
    with: { config: { columns: { metadata: true } } },
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Agent not found" });

  const [[pending], [agents], firewall, brainBox, machine] = await Promise.all([
    db
      .select({ c: count() })
      .from(permissionRequest)
      .where(and(pendingWhere(organizationId), eq(permissionRequest.vmId, vmId))),
    db
      .select({ c: count() })
      .from(vm)
      .where(and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting"))),
    // The organization's firewall, for the second half of the Software section. Its version is
    // as much a part of "what is this agent running" as the agent's own: everything the agent
    // does on the internet goes through it.
    db.query.vm.findFirst({
      where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm"), ne(vm.status, "deleting")),
      // `ansibleSource` is not shown; it is what "is there newer software for the firewall too"
      // is decided from, so the Software section can answer for both boxes rather than one.
      columns: { software: true, softwareAt: true, ansibleSource: true, provider: true, adoption: true, updateState: true },
    }),
    // The organization's brain keeps the firewall up (docs/plans/gbrain.md §4), so deleting the
    // last agent does not take the firewall with it, and the delete dialog must not say it will.
    db.query.vm.findFirst({
      where: and(eq(vm.organizationId, organizationId), eq(vm.role, "gbrain"), ne(vm.status, "deleting")),
      columns: { id: true },
    }),
    machineInfoFor({ ...row, organizationId }),
  ]);
  // A firewall the organization runs: the newest standalone release against the one it reports.
  const firewallUpdate = !firewall
    ? null
    : firewall.provider === "adopted"
      ? firewall.adoption?.updater === true && adoptedUpdateCode(firewall)
        ? adoptedAvailable(await adoptedReleaseVersion(), firewallRelease(firewall.adoption), { reported: firewallReportsRelease(firewall.adoption) })
        : null
      : await updateAvailableFor(firewall);

  // The emergency stop, if this agent is under one. Joined to the person who pressed it, because
  // "who and when" is the whole content of this notice (docs/features/kill-switch.md).
  const [kill] = await db
    .select({
      state: agentKillSwitch.state,
      source: agentKillSwitch.source,
      enforcement: agentKillSwitch.enforcement,
      openclawStopped: agentKillSwitch.openclawStopped,
      engagedAt: agentKillSwitch.engagedAt,
      byName: user.name,
      byEmail: user.email,
    })
    .from(agentKillSwitch)
    .leftJoin(user, eq(user.id, agentKillSwitch.engagedByUserId))
    .where(eq(agentKillSwitch.vmId, vmId))
    .limit(1);

  return {
    vm: {
      id: row.id,
      name: row.name,
      displayName: row.config?.metadata?.displayName ?? null,
      hostname: agentHostname(row),
      // A person opens it: the tailnet name with Remote access (a self-hosted console).
      pagesOrigin: agentPagesOrigin(row, { tailnet: (await tailnetPagesNames(organizationId, [row.id])).get(row.id) }),
      openPending: handleCertificatePending(row),
      status: row.status,
      secured: row.secured,
      devBuild: devBuildOf(row),
      ramGb: row.ramGb,
      diskGb: row.diskGb,
      internalZone: row.internalZone,
      serverType: row.serverType,
      zone: row.zone,
      ipv4: row.ipv4,
      createdAt: row.createdAt.toISOString(),
      errorMessage: row.errorMessage,
      stopReason: row.stopReason,
      setup: row.provision
        ? { stage: row.provision.stage, task: row.provision.task ?? null, at: row.provision.at }
        : null,
      pendingRequests: Number(pending?.c ?? 0),
      machineInfo: machine,
      adopted: adoptedAgentView(row, row.provider === "adopted" ? await adoptedReach(organizationId, row.id) : null, consoleUrl()),
      docker:
        row.provider === "docker" && row.docker
          ? { memoryGb: Math.round(row.docker.memoryMb / 1024), dockerInside: !!row.docker.dockerInside, egressPendingSince: row.docker.egressLocked || row.status === "off" ? null : (row.docker.egressPendingSince ?? null),
              egressPendingWhy: row.docker.egressPendingWhy ?? null,
              pagesProblem: await dockerPagesProblem(row),
            }
          : null,
    },
    canManage: hasPermission(memberRole as MemberRole, "manageAgents"),
    supportEmail: supportAddress(),
    agentCount: Number(agents?.c ?? 0),
    hasBrain: !!brainBox,
    software: softwareView(row.software, row.softwareAt),
    machine: row.provider === "adopted" ? { version: row.adoption?.version ?? null, openclaw: row.adoption?.openclaw ?? null } : null,
    killed:
      kill && STOPPED_STATES.includes(kill.state)
        ? {
            state: kill.state,
            by: kill.byName || kill.byEmail || null,
            at: kill.engagedAt?.toISOString() ?? null,
            source: kill.source,
            openclawStopped: kill.openclawStopped,
            enforcement: kill.enforcement,
          }
        : null,
    firewall: firewall
      ? {
          software: softwareView(firewall.software, firewall.softwareAt),
          available: firewallUpdate,
          machine: firewall.provider === "adopted" ? { version: firewallRelease(firewall.adoption) } : null,
        }
      : null,
  };
}
