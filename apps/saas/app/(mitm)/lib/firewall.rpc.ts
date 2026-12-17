import { adoptedFromBeat, beatOfRemovedFirewall, isConfirmed, stashPairCode } from "@/app/(vm)/lib/adopt.server";
import { onAgentCallResult } from "@/app/(vm)/lib/agent-call.server";
import { onAutoApproveCommandResult, refreshAutoApproveCopy } from "@/app/(security)/lib/auto-approve-rules.server";
import { billing } from "@/lib/billing/server";
import { noticeServerOff } from "@/app/(vm)/lib/stop-reason.server";
import { supportAddress } from "@/lib/support-address";
import { stopLine } from "@/app/(vm)/lib/stop-reason";
import type { VmStopReason } from "@/lib/db/schema/vm";
import { onAutoUpdateCommandResult, proposeAutoUpdateFromBeat } from "@/app/(vm)/lib/auto-update.server";
import { ADOPTED_UNPAID_ACTIONS, adoptedUpdateCode, firewallRelease, plainText } from "@/app/(vm)/lib/adopted";
import { onEmailCommandResult } from "@/app/(templates)/lib/template-mailbox.server";
import {
  onPhoneResult,
  syncPhoneSnapshot,
} from "@/app/(phone)/lib/phone.server";
import { onDoctorCommandResult } from "@/app/(doctor)/lib/doctor.server";
import { onTeamChatCommandResult, syncTeamChatFromBeat } from "./team-chat.server";
import { agentmailFeatureStamp, onAgentMailCommandResult, syncAgentMailSnapshot } from "@/app/(agentmail)/lib/agentmail.server";
import { ORPCError } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { authedProcedure } from "@/lib/orpc";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { agentsReachWithKeys } from "./agents-reach";
import { devBuildOf } from "@/app/(vm)/lib/ansible-source";
import {
  FirewallCommandConflict,
  commandIsStale,
  handoutNextCommand,
  listOpenCommands,
  queueFirewallCommand,
  scrubSpentContainerCodes,
  settleFirewallResult,
  type FirewallCommandRow,
} from "./firewall-commands.server";
import { onExitCommandResult, residentialFromBeat } from "./exit.server";
import { onChannelCommandResult, onChannelReconcileReport, reconcileChannelInventory } from "@/app/(channels)/lib/channels.server";
import { confirmPendingBindings, hasOpenLlmChange, onLlmCheckLanding, onLlmCommandResult, onLlmRefreshReport, reconcileAgentBindings, reconcileLlmHealth, retryFailedLlmPushes } from "@/app/(llm)/lib/llm.server";
import { onWebSearchCommandResult } from "@/app/(web-search)/lib/web-search.server";
import { connectorsFeatureStamp, onConnectorCommandResult } from "@/app/(integrations)/lib/connectors.server";
import { onMcpServerCommandResult } from "@/app/(integrations)/lib/mcp-servers.server";
import { driveFeatureStamp, onDriveCommandResult } from "@/app/(drive)/lib/drive.server";
import { googleFeatureStamp, onGoogleCommandResult, onGoogleTokenReport } from "@/app/(google)/lib/google.server";
import { onWebhookCommandResult, onWebhookInventory } from "@/app/(webhooks)/lib/webhooks.server";
import { onTailscaleCommandResult } from "@/app/(tailscale)/lib/tailscale.server";
import { onDevicesCommandResult } from "@/app/(mac)/lib/mac.server";
import { onContainerRuleResult } from "./container-changes.server";
import { onBrainCommandResult } from "@/app/(brain)/lib/brain-connections.server";
import { retryFailedBrainPushes } from "@/app/(brain)/lib/brain-llm.server";
import { onKillCommandResult, reconcileKillFromBeat } from "@/app/(kill)/lib/kill-switch.server";
import { ensureAiReviewDefault } from "./egress-ai.server";
import { onUpdateCommandResult } from "@/app/(agents)/lib/agent-update.server";
import { runGetRecoveryChallenge } from "./recovery-confirm.server";
import { openFirewallLogs } from "./firewall-logs.server";
import { recoveryChallengeInputSchema } from "./recovery-confirm.schema";
import { runGetCodeTap } from "./code-tap.server";
import { codeTapInputSchema } from "./code-tap.schema";
import { onUpdateAllCommandResult } from "@/app/(vm)/lib/update-all.server";
import { onApplyCommandResult } from "@/app/(templates)/lib/template-code.server";
import { onSkillApplyCommandResult } from "@/app/(skills)/lib/skill-apply.server";
import { onCheckCommandResult, recordTemplateChecks } from "@/app/(templates)/lib/template-check.server";
import { onSshCommandResult, splitSshSecret } from "@/app/(ssh)/lib/ssh-access.server";
import { firewallRunState, onAdoptedUpdateResult, updateStateFromBeat } from "./firewall-update.server";
import { onFirewallBeat } from "@/app/(llm)/lib/included-ai.server";
import { reconcileLlmInventory, runDismissFirewallForgotten } from "./firewall-forgotten.server";
import { onGatewayNoCreditReport, onGatewayRecoveredReport } from "@/app/(llm)/lib/gateway-credit.server";
import {
  backupStateFromBeat,
  onBackupCommandResult,
  onBackupRestoreReport,
  onBackupRunReport,
  onFirewallRestoreReport,
  reconcileFirewallRestore,
  reconcileRestoreFromBackup,
} from "@/app/(backups)/lib/backups.server";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { emit } from "@/lib/events";
import { runGetFirewallUsage } from "@/app/(metering)/lib/metering.rpc";
import { powerOnServer, probeServer, rebootServer } from "@/app/(vm)/lib/hetzner";
import { hardRebootBox, type HardRebootDeps } from "@/app/(vm)/lib/hard-reboot.server";
import { softwareView } from "@/app/(vm)/lib/software.schema";
import { recordVmSoftware } from "@/app/(vm)/lib/software.server";
import { IDLE_FIREWALL_USD_PER_DAY, rebuildOrgMitmBox, teardownOrgMitmBoxIfIdle } from "@/app/(vm)/lib/provisioning";
import { ProvisioningError } from "@/app/(vm)/lib/provisioning-error";
import { assertCreatePrerequisites } from "@/app/(vm)/lib/create-preflight";
import {
  FIREWALL_PROBE_TTL_MS,
  FIREWALL_PROVISION_STALL_MS,
  FIREWALL_REACHABLE_MS,
  firewallCommandInputSchema,
  type FirewallAction,
  type FirewallHeartbeat,
  type FirewallHeartbeatResponse,
  type FirewallProvisionView,
  type FirewallAdoptedView,
  type FirewallServerProbe,
  type FirewallState,
  type FirewallView,
  type ProxyServiceStatus,
  type ServerRecovery,
  SERVICE_ACTIONS,
  type UnreadableStore,
} from "./firewall.schema";

type VmRow = typeof vm.$inferSelect;
type Probe = (serverId: number) => Promise<{ status: string } | "missing">;

/** Per-box cache of the last Hetzner answer, so polling tabs do not hammer the API. */
const probeCache = new Map<string, FirewallServerProbe>();

/**
 * Ask Hetzner whether the proxy server still exists. Only called while the box is not reporting:
 * a heartbeat already proves the server is there. Never throws; API trouble reads as "unknown".
 */
async function probeBox(
  box: { id: string; status: string; hetznerServerId: number | null; provider: string },
  now: Date,
  probe: Probe,
  force = false,
): Promise<FirewallServerProbe> {
  const cached = probeCache.get(box.id);
  if (!force && cached && now.getTime() - new Date(cached.checkedAt).getTime() < FIREWALL_PROBE_TTL_MS) return cached;
  let status: string = "unknown";
  // An adopted firewall runs on the organization's own machine: there is no server of ours to ask
  // about, and reading it as `missing` offered a rebuild (byoc.md §10). It stays `unknown`, which
  // offers no recovery at all.
  if (box.provider === "adopted") {
    status = "unknown";
  } else if (box.hetznerServerId) {
    try {
      const r = await probe(box.hetznerServerId);
      status = r === "missing" ? "missing" : r.status;
    } catch (error) {
      console.error("[firewall] Hetzner probe failed", { vmId: box.id, error });
    }
  } else if (box.status !== "creating" && box.status !== "initializing") {
    // A row past provisioning with no server id never got a server (or is a seeded stand-in).
    status = "missing";
  }
  const result = { status, checkedAt: now.toISOString() };
  probeCache.set(box.id, result);
  return result;
}

/** The adopted half of the Firewall page's box view (docs/plans/byoc.md §2, §8). Null on a created box. */
export function adoptedFirewallView(box: Pick<VmRow, "provider" | "adoption" | "pagesAddress" | "updateState">, agents = 0, unpaid = false): FirewallAdoptedView | null {
  if (box.provider !== "adopted") return null;
  const a = box.adoption;
  return {
    level: a?.level ?? "limited",
    confirmed: !!a?.confirmedAt,
    fingerprint: a?.fingerprint ?? null,
    // The machine's own word: plain text, no bidi or zero-width characters (review finding 10).
    hostname: plainText(a?.hostname, 253),
    seenFrom: a?.seenFrom ?? null,
    seenFromTrusted: a?.seenFromTrusted !== false,
    pagesAddress: box.pagesAddress ?? null,
    install: a?.install ?? null,
    // Not the beat's 0.1.0 from a firewall on 0.15.0 (PR 888): the release, or nothing.
    version: firewallRelease(a),
    updater: a?.updater === true,
    // Not known until a beat has said what this firewall can do.
    updateCode: box.updateState ? adoptedUpdateCode(box) : null,
    updatesUnpaid: unpaid,
    notAdded: a?.notAdded?.count ?? 0,
    agents,
  };
}

function canManage(memberRole: string): boolean {
  return hasPermission(memberRole as MemberRole, "manageFirewall");
}

function isReachable(row: VmRow | undefined, now: Date): boolean {
  return !!row?.lastSeenAt && now.getTime() - row.lastSeenAt.getTime() <= FIREWALL_REACHABLE_MS;
}

/** The hero's words for a stopped firewall server (docs/features/stop-reasons.md). */
function firewallStop(status: string, reason: VmStopReason | null): { label: string; detail: string; unexpected: boolean } | null {
  if (status !== "off" || reason?.layer !== "server") return null;
  const line = stopLine(reason, { role: "mitm", support: supportAddress() });
  return line ? { label: line.label, detail: line.detail, unexpected: line.unexpected } : null;
}

/** Same rules as `getOrgFirewallState`, computed from rows already in hand. */
function stateOf(rows: Pick<VmRow, "role" | "status">[]): FirewallState {
  const mitm = rows.filter((r) => r.role === "mitm");
  if (mitm.some((r) => r.status === "running")) return "active";
  if (mitm.length > 0) return "starting";
  return rows.some((r) => r.role === "openclaw") ? "inactive" : "none";
}

/** Everything the Firewall page shows. One `vm` query plus the metering count. */
export async function runGetFirewall(
  organizationId: string,
  memberRole: string,
  opts: { now?: Date; probe?: Probe } = {},
): Promise<FirewallView> {
  const now = opts.now ?? new Date();
  const probe = opts.probe ?? probeServer;
  const [rows, usage] = await Promise.all([
    db.query.vm.findMany({
      where: and(eq(vm.organizationId, organizationId), sql`${vm.status} <> 'deleting'`),
      columns: {
        id: true,
        name: true,
        role: true,
        status: true,
        secured: true,
        zone: true,
        serverType: true,
        privateIp: true,
        ipv4: true,
        hetznerServerId: true,
        organizationId: true,
        stopReason: true,
        createdAt: true,
        lastSeenAt: true,
        serviceStatus: true,
        updateState: true,
        provision: true,
        errorMessage: true,
        updatedAt: true,
        software: true,
        softwareAt: true,
        idleSince: true,
        ansibleSource: true,
        storeHealth: true,
        provider: true,
        adoption: true,
        pagesAddress: true,
      },
    }),
    runGetFirewallUsage(organizationId),
  ]);

  const box = rows.find((r) => r.role === "mitm");
  // The Firewall page only shows service commands; channel commands have their own page.
  const pending = box
    ? ((await listOpenCommands(box.id, now)).find((c) => (SERVICE_ACTIONS as readonly string[]).includes(c.action)) ?? null)
    : null;
  const reachable = isReachable(box as VmRow | undefined, now);
  const server = box && !reachable ? await probeBox(box, now, probe) : null;
  // Off at Hetzner and nobody here stopped it: recorded, so the page and Problems say so.
  let stopReason = box?.stopReason ?? null;
  if (box && server?.status === "off" && !stopReason) {
    stopReason = await noticeServerOff(box, now, { status: async () => "off" }).catch(() => null);
  }
  const provision = box ? provisionOf(box, now) : null;
  // A box in the middle of updating itself stops beating ~30s in. Without this the page would
  // offer a reboot, and pressing it would kill the Ansible run half way through.
  const run = box ? await firewallRunState(box, now) : null;
  const updateGate = run ? { inFlight: run.updating, stalled: run.stalled } : undefined;

  return {
    state: stateOf(rows),
    canManage: canManage(memberRole),
    canTearDown: memberRole === "owner",
    box: box
      ? {
          id: box.id,
          name: box.name,
          status: box.status,
          zone: box.zone,
          serverType: box.serverType,
          privateIp: box.privateIp,
          ipv4: box.ipv4,
          createdAt: box.createdAt.toISOString(),
          lastSeenAt: box.lastSeenAt?.toISOString() ?? null,
          serviceStatus: (box.serviceStatus as ProxyServiceStatus | null) ?? null,
          server,
          // An adopted firewall has no server of ours: nothing to power on, reboot or rebuild.
          recovery: box.provider !== "adopted" && (server || provision) ? recoveryFor(server, provision, updateGate).action : null,
          hasServer: !!box.hetznerServerId,
          adopted: adoptedFirewallView(
            box,
            rows.filter((r) => r.role !== "mitm" && r.provider === "adopted" && r.status !== "deleting").length,
            box.provider === "adopted" && (await billing.isStopped(organizationId)),
          ),
          provision,
          software: softwareView(box.software, box.softwareAt),
          idleSince: box.idleSince?.toISOString() ?? null,
          devBuild: devBuildOf(box),
          unreadableStores: box.storeHealth ?? [],
          stop: firewallStop(box.status, stopReason),
        }
      : null,
    reachable,
    // An agent the organization runs is protected once it has paired: before that nothing goes through.
    securedAgents: rows.filter((r) => r.role === "openclaw" && r.secured && !(r.provider === "adopted" && r.status === "creating")).length,
    usage,
    idleCostUsdPerDay: IDLE_FIREWALL_USD_PER_DAY,
    pendingCommand: pending
      ? {
          id: pending.id,
          action: pending.action as FirewallAction,
          requestedAt: pending.createdAt.toISOString(),
          stale: commandIsStale(pending, now),
        }
      : null,
  };
}

/**
 * Tear down a firewall that is being kept with no agents behind it. Owners only, and only while it
 * really is idle: this deletes the box that holds every channel token, every model key and the
 * certificate authority, and the only way back afterwards is its own backup.
 *
 * Deliberately narrow. It is not a way to delete a firewall that has agents — that is what
 * destroying the agents does — and it refuses rather than cascading.
 */
export async function runTearDownFirewallBox(organizationId: string, actor: { userId: string; memberRole: string }): Promise<{ ok: true }> {
  if (actor.memberRole !== "owner") {
    throw new ORPCError("FORBIDDEN", { message: "Only an owner can tear the firewall down." });
  }
  const box = await db.query.vm.findFirst({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm"), sql`${vm.status} <> 'deleting'`),
  });
  if (!box) throw new ORPCError("NOT_FOUND", { message: "This organization has no firewall box." });
  if (!box.idleSince) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Your firewall still has agents behind it. Destroy them first: a firewall is torn down with its last agent.",
    });
  }
  const gone = await teardownOrgMitmBoxIfIdle(organizationId, { discardAgentMail: true });
  if (!gone) {
    // `teardownOrgMitmBoxIfIdle` returns null when an agent turned up between the check above and
    // the call — which is a race worth saying out loud rather than reporting a silent success.
    throw new ORPCError("CONFLICT", { message: "An agent was created just now, so your firewall was left running." });
  }
  await emit({
    type: "vm.delete",
    organizationId,
    actorUserId: actor.userId,
    payload: { vmId: gone.vmId, name: gone.name, role: "mitm", reason: "idle firewall torn down by an owner" },
  });
  return { ok: true };
}

/**
 * Queue one service command for the org's proxy box. One at a time: refused while another
 * service command is open and not yet stale (the box never answered).
 */
export async function runFirewallCommand(
  organizationId: string,
  action: FirewallAction,
  actor: { userId: string; memberRole: string },
  now: Date = new Date(),
): Promise<{ commandId: string }> {
  if (!canManage(actor.memberRole)) {
    throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  }

  const box = await db.query.vm.findFirst({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm"), sql`${vm.status} <> 'deleting'`),
  });
  if (!box || box.status !== "running") {
    throw new ORPCError("BAD_REQUEST", { message: "The firewall isn’t running yet." });
  }
  if (!isReachable(box, now)) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Your firewall hasn’t reported in recently, so it can’t take commands right now.",
    });
  }

  let command: { id: string };
  try {
    command = await queueFirewallCommand({
      organizationId,
      mitmVmId: box.id,
      action,
      requestedByUserId: actor.userId,
      exclusive: true,
      now,
    });
  } catch (error) {
    if (error instanceof FirewallCommandConflict) throw new ORPCError("CONFLICT", { message: error.message });
    throw error;
  }

  await emit({
    type: "firewall.command",
    organizationId,
    actorUserId: actor.userId,
    payload: { vmId: box.id, name: box.name, action, commandId: command.id },
  });
  return { commandId: command.id };
}

/** What a settled service command becomes in the activity feed. */
async function onServiceCommandResult(box: VmRow, row: FirewallCommandRow): Promise<void> {
  await emit({
    type: "firewall.result",
    organizationId: box.organizationId,
    actorUserId: row.requestedByUserId,
    payload: {
      vmId: box.id,
      name: box.name,
      action: row.action,
      commandId: row.id,
      ok: row.result?.ok ?? false,
      status: row.result?.status ?? "",
      message: row.result?.message ?? "",
    },
  });
}

/**
 * An event, once, when the set of stores a firewall cannot read changes (T-53).
 *
 * The beat carries this every five seconds, so it is the CHANGE that is worth recording, not the
 * state — the state is on the row and on the page. Both directions are emitted: an owner has to be
 * able to see when it started, and support has to be able to see that it cleared, which is what
 * happens by itself as soon as anything is written into the store under the current key.
 *
 * Best effort, and called outside the results loop: a firewall must not stop reporting because an
 * event row would not insert.
 */
async function noteUnreadableStores(box: VmRow, stores: UnreadableStore[] | undefined): Promise<void> {
  if (!stores) return; // the box said nothing; `undefined` is not "all clear"
  const before = (box.storeHealth ?? []).map((s) => s.store).sort();
  const after = stores.map((s) => s.store).sort();
  if (before.join(",") === after.join(",")) return;
  await emit({
    type: after.length ? "firewall.stores_unreadable" : "firewall.stores_readable",
    organizationId: box.organizationId,
    payload: {
      boxId: box.id,
      stores: after,
      // The box's own decrypt message. Not a secret and not a store's contents, and it is the
      // difference between a wrong key and a truncated file.
      errors: stores.map((s) => `${s.store}: ${s.error}`),
    },
  });
}

/**
 * The box's heartbeat: record when it reported and what the proxy service is doing, settle the
 * commands it ran since the last beat, and hand out the oldest queued command once.
 *
 * Bumps `vm.updatedAt` every beat; nothing reads that column for mitm rows.
 */
export async function recordFirewallHeartbeat(
  box: VmRow,
  beat: FirewallHeartbeat,
  now: Date = new Date(),
): Promise<FirewallHeartbeatResponse> {
  // An adopted firewall nobody has confirmed yet (docs/plans/byoc.md §2): it is seen, and what it
  // says about itself is kept, and nothing else. No result is settled, no snapshot written, no
  // command handed out: whoever used a leaked code must not write a thing for the organization.
  // An adopted firewall being removed: its `agents.unpair` commands, then its row goes.
  if (box.provider === "adopted" && box.status === "deleting") {
    await db.update(vm).set({ lastSeenAt: now }).where(eq(vm.id, box.id));
    for (const result of [...(beat.results ?? []), ...(beat.result ? [beat.result] : [])]) await settleFirewallResult(box.id, result);
    return beatOfRemovedFirewall(box, now);
  }
  if (box.provider === "adopted" && !isConfirmed(box)) {
    await db.update(vm).set({ lastSeenAt: now, serviceStatus: beat.proxy }).where(eq(vm.id, box.id));
    await adoptedFromBeat(box, beat, now).catch((error) => console.error("[adopt] beat hook failed", { boxId: box.id, error }));
    return { command: null };
  }
  const results = [...(beat.results ?? []), ...(beat.result ? [beat.result] : [])];
  for (const result of results) {
    // Reports the box makes on its own carry a synthetic id (no command row behind them).
    if (result.command_id.startsWith("llm.refresh:")) {
      await onLlmRefreshReport(box, result);
      continue;
    }
    // A late pairing approval the firewall read back off the agent box (channels.ts `reconcile`).
    // No command behind it: the approve it belongs to settled long ago, possibly as `unconfirmed`.
    if (result.command_id.startsWith("channels.reconciled:")) {
      await onChannelReconcileReport(box, result);
      continue;
    }
    // Sealing or restoring an archive outlives the command that asked for it (a command unsettled
    // for two minutes is called stale), so both outcomes arrive this way too.
    if (result.command_id.startsWith("backup.done:")) {
      await onBackupRunReport(box, result);
      continue;
    }
    if (result.command_id.startsWith("backup.restored:")) {
      await onBackupRestoreReport(box, result);
      continue;
    }
    // The firewall putting itself back. Same shape, and the box restarts right afterwards — so
    // this report may never arrive at all, and `reconcileFirewallRestore` below settles the change
    // from the fingerprint the restored box comes back with.
    if (result.command_id.startsWith("backup.firewall-restored:")) {
      await onFirewallRestoreReport(box, result);
      continue;
    }
    // The gateway refused this firewall's included-tokens calls on ControlClaw's own account,
    // which is every organisation's problem rather than this one's. The control plane checks the
    // balance itself before it believes it (docs/ops/ai-gateway-credit.md).
    if (result.command_id.startsWith("included.no-credit:")) {
      await onGatewayNoCreditReport(box, result).catch((error) => console.error("[gateway-credit] report failed", { boxId: box.id, error }));
      continue;
    }
    // The other half: a call got through, so the refusals this firewall reported are over and the
    // console should stop saying so without waiting for the next cron run.
    if (result.command_id.startsWith("included.recovered:")) {
      await onGatewayRecoveredReport(box).catch((error) => console.error("[gateway-credit] recovery report failed", { boxId: box.id, error }));
      continue;
    }
    // The org Google account's refresh token is dead (revoked at Google, or a Testing app past its
    // seven days). Reported outside any command, so it has to be handled here: a result whose
    // command_id matches no row is dropped by `settleFirewallResult` below.
    // An adopted firewall's update outcome, after its `adopted.update` answered `running`.
    if (result.command_id.startsWith("adopted.updated:")) {
      await onAdoptedUpdateResult(box, result, null).catch((error) => console.error("[adopt] update report failed", { boxId: box.id, error }));
      continue;
    }
    if (result.command_id.startsWith("google.token:")) {
      await onGoogleTokenReport(box, result).catch((error) => console.error("[google] token report failed", { boxId: box.id, error }));
      continue;
    }
    // A rescue key rides exactly one result (`ssh.confirm`), and `settleFirewallResult` writes
    // the result it is given into `firewall_command.result` verbatim. So the key comes out HERE,
    // upstream of the only thing that would persist it, and goes on sealed from `onSshCommandResult`.
    // Applied to every result, not only `ssh.*` ones: nothing else should ever carry a private
    // key, and if something did this is where it would be caught.
    // An adopted firewall's pairing code (`agents.pair-code`): taken out before the result is
    // stored, kept encrypted on the agent's row until the dialog shows it once.
    const withoutCode = result.data?.code !== undefined ? await stashPairCode(box, result) : result;
    const { result: settled, privateKey } = splitSshSecret(withoutCode);
    // A check's credential state goes on before its command reads as done: the page polls for done,
    // then reads the credential.
    await onLlmCheckLanding(box, settled).catch((error) => console.error("[llm] check result failed", { boxId: box.id, error }));
    const row = await settleFirewallResult(box.id, settled);
    if (!row) continue; // unknown or already settled: a replayed beat
    // Rules and logins confirmed with no code on a container firewall: their Activity row.
    await onContainerRuleResult(box, row).catch((error) => console.error("[firewall] container change record failed", { boxId: box.id, error }));
    if ((SERVICE_ACTIONS as readonly string[]).includes(row.action)) await onServiceCommandResult(box, row);
    else if (row.action.startsWith("channels.")) await onChannelCommandResult(box, row);
    else if (row.action.startsWith("llm.")) await onLlmCommandResult(box, row);
    else if (row.action.startsWith("search.")) await onWebSearchCommandResult(box, row);
    else if (row.action.startsWith("connectors.")) await onConnectorCommandResult(box, row);
    else if (row.action.startsWith("mcpservers.")) await onMcpServerCommandResult(box, row);
    else if (row.action.startsWith("drive.")) await onDriveCommandResult(box, row);
    else if (row.action.startsWith("phone.")) await onPhoneResult(box, row);
    else if (row.action.startsWith("agentmail.")) await onAgentMailCommandResult(box, row);
    else if (row.action.startsWith("google.")) await onGoogleCommandResult(box, row);
    else if (row.action.startsWith("webhook.")) await onWebhookCommandResult(box, row);
    else if (row.action.startsWith("tailscale.")) await onTailscaleCommandResult(box, row);
    else if (row.action.startsWith("devices.")) await onDevicesCommandResult(box, row);
    else if (row.action.startsWith("gbrain.")) await onBrainCommandResult(box, row);
    else if (row.action.startsWith("kill.")) await onKillCommandResult(box, row);
    // `onExitCommandResult` settles the change row AND, for the ControlClaw relay, the allowance's
    // token state. It used to be a second `exit.` branch further down, which `else if` made
    // unreachable, so a managed exit never left "starting".
    else if (row.action.startsWith("exit.")) await onExitCommandResult(box, row);
    // Before the `update.` branch, and it has to stay there: `startsWith("update.")` does not match
    // `update-all.`, but the order is what a reader checks, so the narrower prefix goes first.
    // One code path on the firewall, two things it confirms here: a template for an agent, or a
    // skill for several. Each handler takes only the change it has on record.
    else if (row.action.startsWith("apply.")) {
      await onApplyCommandResult(box, row);
      await onSkillApplyCommandResult(box, row);
    }
    else if (row.action.startsWith("tplcheck.")) await onCheckCommandResult(box, row);
    else if (row.action.startsWith("update-all.")) await onUpdateAllCommandResult(box, row);
    // Both prefixes, one branch, and `firewall-update.` has to be named explicitly because
    // `startsWith("update.")` does not match it. `onUpdateCommandResult` tells them apart itself
    // (the firewall's own change points at this box; an agent's does not) and returns SILENTLY
    // when it finds no change — so a result that reaches neither prefix disappears with no error.
    else if (row.action.startsWith("auto-update.")) await onAutoUpdateCommandResult(box, row);
    else if (row.action.startsWith("firewall-update.") || row.action.startsWith("update.") || row.action.startsWith("adopted-update.")) await onUpdateCommandResult(box, row);
    else if (row.action.startsWith("backup.")) await onBackupCommandResult(box, row);
    else if (row.action.startsWith("doctor.")) await onDoctorCommandResult(box, row);
    else if (row.action.startsWith("ssh.")) await onSshCommandResult(box, row, privateKey);
    else if (row.action.startsWith("teamchat.")) await onTeamChatCommandResult(box, row);
    // A template's mailbox step, made once the agent has a mailbox. It only queues; it never waits.
    else if (row.action.startsWith("email.")) await onEmailCommandResult(box, row);
    // The Auto approve list the firewall answered with, for the console's copy.
    else if (row.action.startsWith("autoapprove.")) await onAutoApproveCommandResult(box, row).catch((error) => console.error("[auto-approve] copy failed", { boxId: box.id, error }));
    else if (row.action === "adopted.update") await onAdoptedUpdateResult(box, settled, row).catch((error) => console.error("[adopt] update result failed", { boxId: box.id, error }));
    else if (row.action === "agent.call") await onAgentCallResult(box, row).catch((error) => console.error("[agent.call] result failed", { boxId: box.id, error }));
    // A container firewall's codes leave the stored answers once spent or expired: after the
    // handlers, which read them (the Activity row above looks at the proposal's).
    if (box.provider === "docker") await scrubSpentContainerCodes(box.id, row).catch((error) => console.error("[firewall] container code scrub failed", { boxId: box.id, error }));
  }

  // Self-update state rides the same write. Null means the box said nothing about it (an agent
  // build older than the feature), and must not wipe what it said last time.
  //
  // Stamped NOW, not with the `now` captured at the top of this function: the results loop above
  // has just marked a confirm applied, and `firewallRunState` decides which run a report belongs
  // to by comparing the two. Reusing the request-start stamp puts the first report of every run a
  // few milliseconds *before* its own change, which hides the progress line for a beat.
  const updateState = updateStateFromBeat(beat, new Date());
  // Whether this firewall runs the app connector, from the same beat. Only ever set: a box that
  // stops reporting the feature (a downgrade, a restart mid-run) must not have its connections
  // declared unmanageable on one missed flag.
  const connectors = connectorsFeatureStamp(beat, now);
  // Same rule for the Drive commands: only ever set, never cleared on one missed flag.
  const drive = driveFeatureStamp(beat, now);
  // And for the org Google account's commands. Same rule again: only ever set.
  const google = googleFeatureStamp(beat, now);
  if (beat.phone) await syncPhoneSnapshot(box.organizationId, beat.phone);
  if (beat.agentmail) await syncAgentMailSnapshot(box.organizationId, beat.agentmail);
  // Stores this box could not decrypt (T-53). Written whenever the box said ANYTHING about them,
  // including `[]` — unlike the feature stamps above, "they all opened now" is the answer that
  // clears the warning, and a box that has just been given its key back has to be able to say it.
  // `undefined` is a box that said nothing (an agent build older than the report), which must not
  // be read as all-clear, so it leaves the column alone.
  const storeHealth = beat.stores;
  // Who gets confirmation codes (T-83). Same rule as `stores`: what the box said, including an
  // EMPTY `approved`, because "nobody can confirm anything" is the answer the Firewall page exists
  // to show — while an absent section is a firewall too old for the feature, or one whose channel
  // store would not open, and must leave the column alone rather than read as "nobody".
  const codeRecipients = beat.code_recipients ? { ...beat.code_recipients, at: now.toISOString() } : undefined;
  // Browser enrollment (browser-enrollment.md): the browsers the firewall signs in, and whether it
  // takes Opens at all. Written whenever the box sent the section, so a removed browser leaves the
  // list on the next beat; left alone when it sent none (a firewall older than the feature).
  //
  // A beat that lists its features without `open_v1` and sends no section is a firewall that stopped
  // taking Opens (an access store that would not open, a rebuild from an older image). `open` goes
  // false then, keeping the last list, so Opens are refused with "Update your firewall" instead of
  // sent into a flow the firewall can no longer serve. A beat with no `features` at all says nothing and changes nothing.
  const access = beat.access
    ? { ...beat.access, open: beat.features?.includes("open_v1") === true, logs: beat.features?.includes("open_logs") === true, whatsapp: beat.features?.includes("open_whatsapp") === true, meetings: beat.features?.includes("meetings_transcript") === true, phone: beat.features?.includes("open_phone") === true, doctor: beat.features?.includes("doctor_terminal") === true, doctorChat: beat.features?.includes("doctor_chat") === true, teamChat: beat.features?.includes("team_chat") === true, logins: beat.features?.includes("logins") === true, aiReview: beat.features?.includes("ai_review_history") === true, aiLogReview: beat.features?.includes("ai_log_review") === true, aiRelay: beat.features?.includes("ai_relay") === true, firewallLogs: beat.features?.includes("open_fw_logs") === true, contentRules: beat.features?.includes("open_fw_content_rules") === true, doctorStart: beat.features?.includes("doctor_start") === true, doctorFirewall: beat.features?.includes("doctor_firewall_v1") === true, templateRepair: beat.features?.includes("template_repair") === true, templateCapture: beat.features?.includes("template_capture") === true, doctorFinding: beat.features?.includes("doctor_finding") === true, doctorFindingQuestion: beat.features?.includes("doctor_finding_question") === true, doctorGatewayKey: beat.features?.includes("doctor_gateway_key") === true, controlplaneMcp: beat.features?.includes("controlplane_mcp") === true, mcpServers: beat.features?.includes("mcp_servers") === true, speechFamilies: beat.features?.includes("speech_families") === true, speechWake: beat.features?.includes("speech_wake") === true, meetingsAutoJoin: beat.features?.includes("meetings_autojoin") === true, speechWakeSessions: beat.features?.includes("speech_wake_sessions") === true, speechAlways: beat.features?.includes("speech_always") === true, meetingFullAgent: beat.features?.includes("meeting_full_agent") === true, meetingPresent: beat.features?.includes("meeting_present") === true, meetingConsultModel: beat.features?.includes("meeting_consult_model") === true, phoneVoiceEdit: beat.features?.includes("phone_voice_edit") === true, meetingFollowUp: beat.features?.includes("meeting_followup") === true, meetingInstructions: beat.features?.includes("meeting_instructions") === true, at: now.toISOString() }
    : beat.features && !beat.features.includes("open_v1") && box.access?.open
      ? { ...box.access, open: false, aiLogReview: beat.features.includes("ai_log_review"), aiRelay: beat.features.includes("ai_relay"), at: now.toISOString() }
      : // A firewall rolled back past the AI Log Review split must not keep the flag: it would be
        // sent `checks: false` it cannot read, and run the per-request AI (ai-log-review-split.md).
        beat.features && box.access && ((box.access.aiLogReview === true && !beat.features.includes("ai_log_review")) || (box.access.aiRelay === true && !beat.features.includes("ai_relay")))
        ? { ...box.access, aiLogReview: beat.features.includes("ai_log_review") && box.access.aiLogReview === true, aiRelay: beat.features.includes("ai_relay") && box.access.aiRelay === true, at: now.toISOString() }
        : undefined;
  await db
    .update(vm)
    .set({
      lastSeenAt: now,
      serviceStatus: beat.proxy,
      ...(updateState ? { updateState } : {}),
      ...(connectors ?? {}),
      ...(drive ?? {}),
      ...(google ?? {}),
      ...(agentmailFeatureStamp(beat, now) ?? {}),
      ...(beat.features?.includes("phone") ? { phoneSeenAt: now } : {}),
      ...(storeHealth ? { storeHealth } : {}),
      ...(codeRecipients ? { codeRecipients } : {}),
      ...(access ? { access } : {}),
      ...(beat.agents_reach || beat.doctor_keys || beat.agents_moved ? { agentsReach: agentsReachWithKeys(box.agentsReach, beat, now) } : {}),
    })
    .where(eq(vm.id, box.id));
  // An adopted firewall (docs/plans/byoc.md): how it runs, the agents it paired, a standalone
  // firewall's rules. Until an owner or admin says This is my machine it gets nothing at all: no
  // command, and none of the hooks below, which queue them.
  if (box.provider === "adopted") {
    await adoptedFromBeat(box, beat, now).catch((error) => console.error("[adopt] beat hook failed", { boxId: box.id, error }));
    // The end of paid time: the firewall keeps its last rules and takes no changes (byoc.md §12).
    if (await billing.isStopped(box.organizationId)) return { command: await handoutNextCommand(box.id, now, { only: ADOPTED_UNPAID_ACTIONS }) };
  }
  // Team chat's state, from the beat (docs/features/team-chat.md). Data the console shows; best effort.
  if (beat.template_checks) await recordTemplateChecks(box, beat.template_checks).catch((error) => console.error("[template-check] beat sync failed", { boxId: box.id, error }));
  if (beat.team_chat) await syncTeamChatFromBeat(box, beat.team_chat).catch((error) => console.error("[team-chat] beat sync failed", { boxId: box.id, error }));
  // A newer Auto approve list on the firewall than the console's copy: read it again.
  await refreshAutoApproveCopy(box, beat.auto_approve?.version, now).catch((error) => console.error("[auto-approve] refresh failed", { boxId: box.id, error }));
  await noteUnreadableStores(box, storeHealth).catch((error) => console.error("[firewall] store health hook failed", { boxId: box.id, error }));
  // What the box is running. A separate write because it is a separate question: this one lands
  // a few times a year, the one above lands every five seconds, and `softwareAt` has to mean
  // "since when this version" rather than "last beat". Best effort — a beat must not fail over it.
  await recordVmSoftware(box, beat.software, now);
  // What the firewall says about its residential exit: the last check, the address the world saw,
  // this month's bytes. Best effort and before the hooks that queue work — it is data the console
  // shows, and a beat that fails later should still have recorded it.
  await residentialFromBeat(box, beat).catch((error) => console.error("[exit] beat hook failed", { boxId: box.id, error }));
  // Both may queue an `llm.propose`, handed out just below on this same beat. `onFirewallBeat`
  // runs first: the included-credential proposal should win the organisation's single change slot
  // over a bind that needs that credential to exist.
  // Before the hooks that queue commands: the backup key is data the console shows, not work, and a
  // beat that fails later should still have recorded it.
  await backupStateFromBeat(box, beat, now).catch((error) => console.error("[backups] beat hook failed", { boxId: box.id, error }));
  // Right after `backupStateFromBeat`, which has just mirrored the fingerprint this reads: a
  // firewall that came back with its OLD backup key has finished putting itself back, and the rows
  // the rebuild left behind are reconciled from what it says it holds.
  await reconcileFirewallRestore(box, beat, now).catch((error) => console.error("[backups] firewall-restore reconcile failed", { boxId: box.id, error }));
  // The emergency stop, against what this firewall says it is holding (T-92). A firewall that was
  // rebuilt, or put back from a backup taken before the stop, comes back with an empty kill store
  // and would let every agent straight back out; this is what sends the stop again. Before the
  // hooks that queue work, so it wins the organisation's single change slot — nothing else on this
  // list is more urgent than an agent that is supposed to be cut off and is not.
  await reconcileKillFromBeat(box, beat.kill, now).catch((error) => console.error("[kill-switch] beat reconcile failed", { boxId: box.id, error }));
  // What this firewall says it holds, against the org's connection rows: a connection it does not
  // have is one whose token went with a box that is gone, and one it has again is live again.
  await reconcileChannelInventory(box, beat.inventory?.channels).catch((error) => console.error("[channels] inventory reconcile failed", { boxId: box.id, error }));
  // Which webhook registrations this firewall can serve. A rebuilt box holds no secrets, so the
  // console has to say `needs_setup` rather than showing them healthy while deliveries 503.
  await onWebhookInventory(box.organizationId, beat.inventory?.webhooks ?? []).catch((error) => console.error("[webhooks] inventory reconcile failed", { boxId: box.id, error }));
  // Model providers the database calls active that this firewall does not hold (T-109): marked
  // removed, so the console offers Add again and the included key below is sent as an `add`.
  await reconcileLlmInventory(box, beat.inventory?.credentials, () => hasOpenLlmChange(box.organizationId, now), now).catch((error) =>
    console.error("[firewall] llm inventory reconcile failed", { boxId: box.id, error }),
  );
  // Credentials it holds that need a new sign-in or key, in case the report of it was missed.
  await reconcileLlmHealth(box, beat.inventory?.credentials).catch((error) => console.error("[firewall] llm health reconcile failed", { boxId: box.id, error }));
  await onFirewallBeat(box, beat, now).catch((error) => console.error("[included-ai] beat hook failed", { boxId: box.id, error }));
  await reconcileAgentBindings(box, now).catch((error) => console.error("[llm] binding sweep failed", { boxId: box.id, error }));
  // A model the box did not take (it answered too late, usually on its first boot) is sent again,
  // spaced out and for a bounded time. After the sweep, which may have just proposed a bind instead.
  await retryFailedLlmPushes(box, now).catch((error) => console.error("[llm] push retry failed", { boxId: box.id, error }));
  // The same for the brain's key, whose first push lands before the brain has its certificate. Its
  // own: agents' retries due on every beat must not keep the brain waiting.
  await retryFailedBrainPushes(box, now).catch((error) => console.error("[brain] key push retry failed", { boxId: box.id, error }));
  // A model the box did not answer for in time is not a failure: read what the box now runs and
  // settle it. Only reads a box while something is waiting to be confirmed.
  await confirmPendingBindings(box, now).catch((error) => console.error("[llm] confirm sweep failed", { boxId: box.id, error }));
  // "Start from a backup": carries out the restore a new agent was created with, one archive at a
  // time. After the LLM sweep, so a box that is being filled from a backup already has its model.
  await reconcileRestoreFromBackup(box, now).catch((error) => console.error("[backups] restore-from-backup sweep failed", { boxId: box.id, error }));
  // Last of the three: it wants a key to review with, and the two hooks above are what get the
  // organisation one. It queues nothing, so it does not compete for the command slot.
  await ensureAiReviewDefault(box).catch((error) => console.error("[egress-ai] review default failed", { boxId: box.id, error }));
  // Automatic updates on by default for a new organization: on first use when nobody gets codes,
  // else once somebody can receive the code, ask for it, once. The same for a firewall that holds no
  // permission while the console has updates on (a new firewall after the last agent was deleted).
  // Read against what this beat just said, not the row from before it.
  await proposeAutoUpdateFromBeat(
    { ...box, updateState: updateState ?? box.updateState, codeRecipients: codeRecipients ?? box.codeRecipients },
    now,
  ).catch((error) => console.error("[auto-update] beat proposal failed", { boxId: box.id, error }));
  return { command: await handoutNextCommand(box.id, now) };
}

type ProvisionInput = Pick<VmRow, "status" | "createdAt" | "updatedAt" | "provision" | "errorMessage">;

/**
 * Provisioning view for a box that has not reported ready yet (or whose provisioning failed):
 * what cloud-init last said, or `silent` / `stalled` when it said nothing (a box provisioned
 * before progress reports existed, or one that died mid-way).
 */
export function provisionOf(box: ProvisionInput, now: Date): FirewallProvisionView | null {
  const bootstrapping = box.status === "creating" || box.status === "initializing";
  const failed = box.status === "error";
  if (!bootstrapping && !failed) return null;
  const p = box.provision;
  if (!p) {
    const since = box.updatedAt ?? box.createdAt;
    const stalled = now.getTime() - since.getTime() > FIREWALL_PROVISION_STALL_MS;
    return {
      stage: failed ? "failed" : stalled ? "stalled" : "silent",
      at: since.toISOString(),
      task: null,
      rc: null,
      tail: failed && box.errorMessage ? [box.errorMessage] : [],
    };
  }
  const quietFor = now.getTime() - new Date(p.at).getTime();
  const stage: FirewallProvisionView["stage"] =
    failed || p.stage === "failed"
      ? "failed"
      : p.stage === "done"
        ? "done"
        : quietFor > FIREWALL_PROVISION_STALL_MS
          ? "stalled"
          : p.stage;
  return { stage, at: p.at, task: p.task ?? null, rc: p.rc ?? null, tail: p.tail ?? [] };
}

/** How a run in flight changes what recovery is allowed. See `recoveryFor`. */
export type FirewallUpdateGate = { inFlight: boolean; stalled: boolean };

const NO_UPDATE: FirewallUpdateGate = { inFlight: false, stalled: false };

/**
 * What `runRecoverFirewallBox` will do for a box in its current state, or why nothing can be done.
 *
 * `update` narrows this while the box is re-provisioning itself, and narrows ONLY the reboot.
 * Rebooting a box in the middle of its own Ansible run is the worst thing this feature can cause:
 * it leaves the role half applied, and the way out of that is a rebuild. Withholding the rebuild
 * too — which is what an earlier version of this did — meant a bricked firewall had nothing at
 * all to press for the 45 minutes the run stayed "in flight".
 *
 * So: during the quiet window a healthy run is expected to have, nothing is offered. Once the box
 * has been silent far longer than any run reports for, the reboot becomes a rebuild instead,
 * because at that point the run is not coming back and the half-applied role is the problem.
 */
export function recoveryFor(
  server: FirewallServerProbe | null,
  provision: FirewallProvisionView | null = null,
  update: FirewallUpdateGate = NO_UPDATE,
): { action: ServerRecovery | null; reason: string } {
  const base = baseRecoveryFor(server, provision);
  if (!update.inFlight || base.action !== "reboot") return base;
  if (update.stalled) {
    // Not a quiet window any more. A rebuild is the documented way out of a half-applied role.
    return { action: "rebuild", reason: "create a new server for this proxy" };
  }
  return { action: null, reason: "Your firewall is updating itself. It stops reporting for a few minutes while it does; wait for it to report in." };
}

function baseRecoveryFor(
  server: FirewallServerProbe | null,
  provision: FirewallProvisionView | null,
): { action: ServerRecovery | null; reason: string } {
  // A box still provisioning is left alone until it fails or stalls; then only a rebuild helps
  // (a reboot does not re-run cloud-init).
  if (provision) {
    if (provision.stage === "failed" || provision.stage === "stalled") {
      return { action: "rebuild", reason: "create a new server for this proxy" };
    }
    if (server?.status === "missing") return { action: "rebuild", reason: "create a new server for this proxy" };
    return { action: null, reason: "The proxy box is still being provisioned; give it a few minutes." };
  }
  switch (server?.status) {
    case "off":
      return { action: "power_on", reason: "power the server on" };
    case "running":
      return { action: "reboot", reason: "reboot the server" };
    case "missing":
      return { action: "rebuild", reason: "create a new server for this proxy" };
    case "starting":
    case "initializing":
    case "stopping":
      return { action: null, reason: `Hetzner is busy with the server (${server.status}); wait a minute.` };
    default:
      return { action: null, reason: "Hetzner could not be asked about the server; try again shortly." };
  }
}

/**
 * Server-level recovery while the box is not reporting: reboot a quiet server, power on a
 * stopped one, or rebuild a missing one into the same record. Re-probes live first so the action
 * always matches Hetzner's current view; a reporting box is refused (use the service command).
 */
export async function runRecoverFirewallBox(
  organizationId: string,
  actor: { userId: string; memberRole: string },
  deps: {
    probe?: Probe;
    powerOn?: (id: number) => Promise<void>;
    reboot?: (id: number) => Promise<void>;
    rebuild?: () => Promise<unknown>;
  } = {},
): Promise<{ action: ServerRecovery }> {
  if (!canManage(actor.memberRole)) {
    throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  }
  // Stopped because the plan ended: powering the firewall on would run it unpaid.
  await billing.assertNotStopped(organizationId);
  const box = await db.query.vm.findFirst({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm"), sql`${vm.status} <> 'deleting'`),
  });
  if (!box) throw new ORPCError("NOT_FOUND", { message: "This organization has no proxy box." });
  const now = new Date();
  if (isReachable(box, now)) {
    throw new ORPCError("BAD_REQUEST", { message: "The proxy box is reporting; restart its service instead." });
  }
  const server = await probeBox(box, now, deps.probe ?? probeServer, true);
  const provision = provisionOf(box, now);
  const run = await firewallRunState(box, now);
  const { action, reason } = recoveryFor(server, provision, { inFlight: run.updating, stalled: run.stalled });
  if (!action) throw new ORPCError("BAD_REQUEST", { message: reason });

  // A rebuild writes the console's address and the ACME email into the new box. A self-hosted
  // console missing one of those, or the inert SSH key, says which here, rather than as "try again" from the catch below.
  let controlclawUrl = "";
  if (action !== "power_on" && action !== "reboot" && !deps.rebuild) {
    try {
      controlclawUrl = assertCreatePrerequisites();
    } catch (error) {
      if (error instanceof ProvisioningError) throw new ORPCError("BAD_REQUEST", { message: error.message });
      throw error;
    }
  }

  try {
    if (action === "power_on") {
      await (deps.powerOn ?? powerOnServer)(box.hetznerServerId!);
      // On again: a box recorded as off (a stop nobody made, docs/features/stop-reasons.md) runs.
      await db.update(vm).set({ status: "running", stopReason: null }).where(and(eq(vm.id, box.id), eq(vm.status, "off")));
    } else if (action === "reboot") await (deps.reboot ?? rebootServer)(box.hetznerServerId!);
    else
      await (
        deps.rebuild ??
        (() =>
          rebuildOrgMitmBox(organizationId, {
            controlclawUrl,
            // A failed or stalled provision leaves a useless server behind; replace it.
            replaceExisting: provision?.stage === "failed" || provision?.stage === "stalled",
          }))
      )();
  } catch (error) {
    console.error("[firewall] recovery failed", { vmId: box.id, action, error });
    throw new ORPCError("INTERNAL_SERVER_ERROR", { message: `Could not ${reason}. Try again in a moment.` });
  }
  // The old probe answer is wrong now; the next page read asks Hetzner again.
  probeCache.delete(box.id);
  await emit({
    type: "firewall.server",
    organizationId,
    actorUserId: actor.userId,
    payload: { vmId: box.id, name: box.name, action },
  });
  return { action };
}

/**
 * Hard reboot: reboot the firewall's server at Hetzner whenever it has one, not only in the
 * recovery state. For a box that reports but cannot do its job (its network is wedged, the proxy
 * will not come back after Restart). Refused while the box is updating itself, for the same reason
 * `recoveryFor` withholds the reboot then: it would stop the Ansible run half way.
 */
export async function runHardRebootFirewall(
  organizationId: string,
  actor: { userId: string; memberRole: string },
  deps: HardRebootDeps = {},
): Promise<{ ok: true }> {
  if (!canManage(actor.memberRole)) {
    throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  }
  const box = await db.query.vm.findFirst({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm"), sql`${vm.status} <> 'deleting'`),
  });
  if (!box) throw new ORPCError("NOT_FOUND", { message: "This organization has no proxy box." });
  const run = await firewallRunState(box, new Date());
  if (run.updating && !run.stalled) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall is updating itself. Give it a few minutes; a reboot now would stop the update halfway." });
  }
  await hardRebootBox(box, deps);
  // The old probe answer is wrong now; the next page read asks Hetzner again.
  probeCache.delete(box.id);
  await emit({
    type: "firewall.server",
    organizationId,
    actorUserId: actor.userId,
    payload: { vmId: box.id, name: box.name, action: "hard_reboot" },
  });
  return { ok: true };
}

const getFirewall = authedProcedure.handler(async ({ context }) => {
  return runGetFirewall(context.session.organizationId, context.session.memberRole ?? "");
});

const commandFirewall = authedProcedure.input(firewallCommandInputSchema).handler(async ({ input, context }) => {
  return runFirewallCommand(context.session.organizationId, input.action, {
    userId: context.session.userId,
    memberRole: context.session.memberRole ?? "",
  });
});

const recoverFirewallBox = authedProcedure.handler(async ({ context }) => {
  return runRecoverFirewallBox(context.session.organizationId, {
    userId: context.session.userId,
    memberRole: context.session.memberRole ?? "",
  });
});

const hardRebootFirewallBox = authedProcedure.handler(async ({ context }) => {
  return runHardRebootFirewall(context.session.organizationId, {
    userId: context.session.userId,
    memberRole: context.session.memberRole ?? "",
  });
});

const tearDownFirewallBox = authedProcedure.handler(async ({ context }) => {
  return runTearDownFirewallBox(context.session.organizationId, {
    userId: context.session.userId,
    memberRole: context.session.memberRole ?? "",
  });
});

/** The sealed answer for a change no channel could deliver a code for (T-99). Owners and admins. */
const recoveryChallenge = authedProcedure.input(recoveryChallengeInputSchema).handler(async ({ input, context }) => {
  return runGetRecoveryChallenge(context.session.organizationId, { memberRole: context.session.memberRole ?? "" }, input.changeId);
});

/** A change's Telegram buttons: the number for the code dialog, and its code once tapped. */
const codeTap = authedProcedure.input(codeTapInputSchema).handler(async ({ input, context }) => {
  return runGetCodeTap(context.session.organizationId, { memberRole: context.session.memberRole ?? "" }, input.changeId);
});

/** "Got it" on the overview's list of what a deleted firewall took with it (T-109). */
const dismissForgotten = authedProcedure.handler(async ({ context }) => {
  return runDismissFirewallForgotten(context.session.organizationId, context.session.memberRole ?? "");
});

/** The firewall's own Logs page, opened in a new tab on the firewall (T-148). */
const openLogs = authedProcedure.handler(async ({ context }) => {
  return openFirewallLogs(context.session.organizationId, { userId: context.session.userId, email: context.user.email ?? null, memberRole: context.session.memberRole ?? "" });
});

export const firewallRouter = {
  get: getFirewall,
  openLogs,
  dismissForgotten,
  recoveryChallenge,
  codeTap,
  command: commandFirewall,
  recover: recoverFirewallBox,
  hardReboot: hardRebootFirewallBox,
  tearDown: tearDownFirewallBox,
};
