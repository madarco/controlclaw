import { adoptedAgentView } from "@/app/(vm)/lib/adopted";
import { consoleUrl } from "@/app/(vm)/lib/adopt.server";
import { machineInfoFor } from "@/app/(vm)/lib/machine-info.server";
import { handleCertificatePending } from "@/app/(agents)/lib/agent-domain";
import { billing } from "@/lib/billing/server";
import { authedProcedure, viaTool } from "@/lib/orpc";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { eq, and, count } from "drizzle-orm";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { EMPTY_GLANCE, loadAgentGlances } from "@/app/(agents)/lib/agent-glance.server";
import { pendingWhere } from "@/app/(requests)/lib/requests.rpc";
import { ORPCError } from "@orpc/server";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { deleteVmSchema, destroyVmSchema, vmIdSchema, vmPowerSchema, vmStopSchema } from "./vm.schema";
import { clearStopReason, noticeServerOff, reasonFromCall, setStopReason } from "../lib/stop-reason.server";
import { readOpenClawDoctor, startOpenClawDoctor } from "../lib/openclaw-doctor.server";
import { liveStopReason } from "../lib/openclaw-doctor";
import type { VmAdoption, VmStopReason } from "@/lib/db/schema/vm";
import {
  getServer,
  powerOffServer,
} from "../lib/hetzner";
import { deleteAgentBox } from "../lib/vm-delete.server";
import { runHardRebootAgent } from "../lib/hard-reboot.server";
import {
  startVm as agentStartVm,
  stopVm as agentStopVm,
  restartVm as agentRestartVm,
  getVmStatus as agentGetVmStatus,
} from "../lib/vm-command";
import { emit } from "@/lib/events";
import { openLink, type OpenNext } from "../lib/open-link.server";
import { softwareView } from "../lib/software.schema";
import { recordVmSoftware } from "../lib/software.server";
import { updateAvailableForMany } from "../lib/update-available.server";
import { diskLockedBadge } from "../lib/disk-badge";
import { diskCardNote, recoverableDisk } from "../lib/disk-pairing";
import { runPauseVm, runResumeAdopted, runResumeDocker, runResumeVm } from "../lib/pause.server";
import { pairingOpts } from "../lib/disk-encryption";
import { agentKillBadges } from "@/app/(kill)/lib/kill-switch.server";
import { firewallAfterDelete } from "@/app/(vm)/lib/provisioning";

/**
 * Columns safe to hand to the browser. The `vm` row also holds the SaaS<->VM EdDSA keypairs and the
 * one-time bootstrap token hash; those must never leave the server.
 */
const PUBLIC_VM_COLUMNS = {
  id: true,
  organizationId: true,
  name: true,
  // The hostname is `<name>.<domainSuffix>`; the suffix is the box's own (agent-domain.ts).
  domainSuffix: true, transportName: true, handleCertificateReadyAt: true,
  provider: true,
  status: true,
  role: true,
  secured: true,
  ramGb: true,
  zone: true,
  // The Hetzner location (nbg1, ash, …). A fact about where the box runs, and what the console
  // names it by; `zone` is the coarser region it falls in.
  internalZone: true,
  serverType: true,
  ipv4: true,
  errorMessage: true,
  // Why it is stopped (docs/features/stop-reasons.md): a kind, a time, and the name of whoever did it.
  stopReason: true,
  provision: true,
  createdAt: true,
  updatedAt: true,
} as const;

/**
 * Every control below acts on a customer's box: it starts or stops their assistant, or deletes the
 * server outright. The UI hides them from a role that may not use them; this is the same check on
 * the server, so a hand-made RPC call cannot get past it.
 */
function assertCanManageAgents(memberRole: string | null | undefined): void {
  if (!hasPermission((memberRole ?? "") as MemberRole, "manageAgents")) {
    throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can manage agents" });
  }
}

/**
 * Opening an agent — its UI or its live browser — is something every role in the organization can
 * do, including a read-only member. It is still a check: a session with no role in this
 * organization has no business minting a link into one of its boxes.
 */
function assertCanOpenAgent(memberRole: string | null | undefined): void {
  if (!hasPermission((memberRole ?? "") as MemberRole, "openAgent")) {
    throw new ORPCError("FORBIDDEN", { message: "You can’t open this agent" });
  }
}

/**
 * What a role may do once it is inside a box, as the login ticket states it. The same permission
 * the console hides the explorer's write buttons behind (`AgentFilesPage.tsx`), so the box and the
 * UI cannot drift: owners and admins change files, members read them.
 */
function canWriteOnBox(memberRole: string | null | undefined): boolean {
  return hasPermission((memberRole ?? "") as MemberRole, "manageAgents");
}

/** Strip the secret columns from a full row (used where we already loaded one for server-side work). */
function toPublicVm<T extends Record<string, unknown>>(row: T) {
  const picked = Object.fromEntries(Object.keys(PUBLIC_VM_COLUMNS).map((k) => [k, row[k]])) as Pick<T, keyof typeof PUBLIC_VM_COLUMNS & keyof T>;
  // An adopted agent: what it is and what stops it going around the firewall (byoc.md §4, §7).
  // Never the raw `adoption` record, which holds the pairing code's ciphertext while it waits.
  const adopted = typeof row.provider === "string" && typeof row.status === "string"
    ? adoptedAgentView({ provider: row.provider, status: row.status, adoption: row.adoption as VmAdoption | null, agentAddr: row.agentAddr as string | null }, null, consoleUrl())
    : null;
  return { ...picked, adopted };
}

/**
 * The list query reads three more columns than it returns. `software`, `softwareAt` and
 * `ansibleSource` are what "is there newer software for this box" is decided from, and that answer
 * collapses to one boolean per card — the version strings themselves belong to the agent's own
 * page, where there is room to explain them.
 */
const LIST_VM_COLUMNS = { ...PUBLIC_VM_COLUMNS, software: true, softwareAt: true, ansibleSource: true, diskState: true, diskPartners: true, diskSeenAt: true, diskRecoveryBlob: true, diskUnlockIdentity: true, provider: true, adoption: true, agentAddr: true } as const;

const listVms = authedProcedure.handler(async ({ context }) => {
  const vms = await db.query.vm.findMany({
    // role filter: mitm boxes are infrastructure, not user-facing agents.
    where: and(eq(vm.organizationId, context.session.organizationId), eq(vm.role, "openclaw")),
    columns: LIST_VM_COLUMNS,
    // Joined so the agent cards can show the human name chosen at creation.
    with: { config: { columns: { metadata: true } } },
    orderBy: (vm, { desc }) => [desc(vm.createdAt)],
  });
  // Pending approvals per box, plus what each agent answers with and where people reach it — the
  // two lines the console's agent card carries.
  const [pending, glances, killed, firewall] = await Promise.all([
    db
      .select({ vmId: permissionRequest.vmId, c: count() })
      .from(permissionRequest)
      .where(pendingWhere(context.session.organizationId))
      .groupBy(permissionRequest.vmId),
    loadAgentGlances(context.session.organizationId),
    // Which agents the emergency stop has a claim on, so a card can say so instead of "OpenClaw
    // stopped", which is true and tells nobody why (docs/features/kill-switch.md).
    agentKillBadges(context.session.organizationId),
    // An adopted agent's reach, as its firewall reports it (byoc.md §3).
    vms.some((v) => v.provider === "adopted")
      ? db.query.vm.findFirst({ where: and(eq(vm.organizationId, context.session.organizationId), eq(vm.role, "mitm")), columns: { agentsReach: true } })
      : Promise.resolve(null),
  ]);
  const pendingByVm = new Map(pending.map((p) => [p.vmId, Number(p.c)]));
  // One GitHub lookup for the whole list, cached per branch — the boxes of one organisation share
  // a repo, so this is a single request however many agents there are. A failed lookup reads as
  // "we do not know", which draws no badge.
  const available = await updateAvailableForMany(vms);
  return vms.map(({ config, provision, software, softwareAt, ansibleSource, diskState, diskPartners, diskSeenAt, diskRecoveryBlob, diskUnlockIdentity, adoption, agentAddr, ...row }) => {
    const glance = glances.get(row.id) ?? EMPTY_GLANCE;
    return {
      ...row,
      adopted: adoptedAgentView({ ...row, adoption, agentAddr }, firewall?.agentsReach?.agents[row.id] ?? null, consoleUrl()),
      openPending: handleCertificatePending(row),
      displayName: config?.metadata?.displayName ?? null,
      pendingRequests: pendingByVm.get(row.id) ?? 0,
      model: glance.model,
      modelApplying: glance.modelApplying,
      channels: glance.channels,
      // Setup progress reported by cloud-init (see POST /api/vm-agent/provision); the log tail stays server-side.
      setup: provision ? { stage: provision.stage, task: provision.task ?? null, at: provision.at } : null,
      // Only the certain answer marks a card. "Unknown" must not look like "up to date" on the
      // agent's own page, where there is a line to explain it — but a badge has no room to say
      // "maybe", and one that appears whenever GitHub is slow would soon be ignored.
      updateAvailable: available.get(row.id)?.state === "available",
      // A machine the organization runs has no encrypted disk of ours (byoc.md §7a).
      diskLocked: row.provider === "adopted" ? false : diskLockedBadge(diskState),
      // Open, and no other box can open it yet: the first minutes of a new agent.
      // On a running agent only: pairing (new), no longer paired, or maybe locked.
      diskNote: row.provider === "adopted" ? null : diskCardNote({ role: row.role, provider: row.provider, status: row.status, diskState, diskPartners, diskSeenAt, secured: row.secured, createdAt: row.createdAt }, pairingOpts()),
      // For the badge's words only: whether a recovery key could open the disk after a restart.
      diskRecoverable: recoverableDisk({ diskRecoveryBlob, diskUnlockIdentity }),
      killSwitch: killed.get(row.id) ?? null,
    };
  });
});

/**
 * What deleting an agent would do, read without changing anything: its name, and whether the
 * organization's firewall goes with it (the rule `teardownOrgMitmBoxIfIdle` applies). For the
 * `agents_delete` tool's preview.
 */
const deletePreview = authedProcedure.input(destroyVmSchema).handler(async ({ input, context }) => {
  assertCanManageAgents(context.session.memberRole);
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, input.id), eq(vm.organizationId, context.session.organizationId), eq(vm.role, "openclaw")),
    columns: { id: true, name: true },
    with: { config: { columns: { metadata: true } } },
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "No such agent." });
  const firewall = await firewallAfterDelete(context.session.organizationId, row.id, input.keepFirewall);
  return {
    name: (row.config?.metadata as { displayName?: string } | null)?.displayName ?? row.name,
    firewallGoes: firewall.hasFirewall && firewall.stays === null,
    firewallStays: firewall.hasFirewall ? firewall.stays : null,
  };
});

const deleteVm = authedProcedure
  .input(destroyVmSchema)
  .handler(async ({ input, context }) => {
    assertCanManageAgents(context.session.memberRole);
    const existingVm = await db.query.vm.findFirst({
      // role filter: the org's mitm box is torn down with its last agent, never deleted directly.
      where: and(eq(vm.id, input.id), eq(vm.organizationId, context.session.organizationId), eq(vm.role, "openclaw")),
    });

    if (!existingVm) {
      throw new ORPCError("NOT_FOUND", { message: "VM not found" });
    }

    // The forget commands, the snapshot hook and the teardown (`vm-delete.server.ts`).
    const done = await deleteAgentBox(existingVm, context.session.userId, { keepFirewall: input.keepFirewall });
    return done.pendingSnapshotId ? { success: true, pendingSnapshotId: done.pendingSnapshotId } : { success: true };
  });

const getVm = authedProcedure
  .input(deleteVmSchema)
  .handler(async ({ input, context }) => {
    // Where it runs and on what (app/(vm)/lib/machine-info.ts), read from the row and its Docker host.
    // A failed read leaves the facts out; the row is still answered, as before.
    const respond = async (row: typeof vm.$inferSelect) => ({
      ...toPublicVm(row),
      machine: await machineInfoFor(row).catch((error) => {
        console.warn("[vm] machine facts not read", { vmId: row.id, error });
        return null;
      }),
    });
    const existingVm = await db.query.vm.findFirst({
      where: and(eq(vm.id, input.id), eq(vm.organizationId, context.session.organizationId)),
    });

    if (!existingVm) {
      throw new ORPCError("NOT_FOUND", { message: "VM not found" });
    }

    // DB vm.status is the authoritative source of truth for lifecycle
    // transitions: provisionOpenclawVm("initializing"), /ready("running"),
    // pauseVm("off"), resumeVm("running"). A Hetzner poll lags by seconds
    // and reports raw power state — it must not undo an explicit lifecycle
    // write. Statuses {creating, initializing, starting, stopping, off,
    // deleting, error} are therefore NEVER overwritten from Hetzner.
    //
    // The single window where we allow Hetzner to influence status is when
    // the DB already says "running": there we can surface a crash (Hetzner
    // -> "error") without fighting pause/resume. We still refuse
    // "running" -> "off" because that transition is owned exclusively by
    // pauseVm and a lagging poll could regress it — unless nobody here stopped it: every stop the
    // console makes notes its reason first, so off with no reason, on a row that has stood still
    // for minutes, is a stop made elsewhere (`noticeServerOff`, docs/features/stop-reasons.md).
    // A box in Docker whose egress is not locked yet: locked now, or stopped if that fails (fails
    // closed, as /ready does). A locked one costs nothing here (the row's flag).
    if (existingVm.provider === "docker" && existingVm.role === "openclaw") {
      const { ensureDockerEgressLocked } = await import("../lib/docker/docker-provision.server");
      const done = await ensureDockerEgressLocked(existingVm).catch((error) => {
        console.error("[docker] egress lock check failed", { vmId: input.id, error });
        return null;
      });
      // Stopped, or a container found gone: the row changed. Pending: the host did not answer or would
      // not stop it, so a state read would only cost another timeout. Locked: the state read below runs.
      if (done === "stopped" || done === "gone" || done === "pending") {
        const fresh = await db.query.vm.findFirst({ where: eq(vm.id, input.id) });
        if (fresh) return await respond(fresh);
      }
    }
    // A box in Docker: the same rule, read from Docker instead of Hetzner (docs/plans/docker-provider.md).
    if (existingVm.provider === "docker" && existingVm.status === "running") {
      try {
        const { dockerBoxState } = await import("../lib/docker/docker-provision.server");
        const state = await dockerBoxState(existingVm);
        if (state.state === "missing") {
          const [updated] = await db.update(vm).set({ status: "error", errorMessage: "Its container is gone from its Docker host." }).where(eq(vm.id, input.id)).returning();
          if (updated) return await respond(updated);
        } else if (state.state === "stopped" && (await noticeServerOff(existingVm, new Date(), { status: async () => "off" }))) {
          const fresh = await db.query.vm.findFirst({ where: eq(vm.id, input.id) });
          if (fresh) return await respond(fresh);
        }
      } catch (error) {
        console.warn("[docker] could not read a box's state", { vmId: input.id, error });
      }
    }
    if (existingVm.hetznerServerId && existingVm.status === "running") {
      try {
        const serverData = await getServer(existingVm.hetznerServerId);
        const server = serverData.server;
        if (server) {
          const VALID_STATUSES = new Set(["creating", "running", "initializing", "starting", "stopping", "off", "deleting", "error"]);
          const mappedStatus = VALID_STATUSES.has(server.status) ? (server.status as (typeof vm.$inferSelect)["status"]) : "error";
          if (mappedStatus === "off" && (await noticeServerOff(existingVm, new Date(), { status: async () => "off" }))) {
            const fresh = await db.query.vm.findFirst({ where: eq(vm.id, input.id) });
            if (fresh) return await respond(fresh);
          }
          if (mappedStatus !== "running" && mappedStatus !== "off") {
            const [updated] = await db
              .update(vm)
              .set({ status: mappedStatus, ipv4: server.public_net.ipv4?.ip ?? existingVm.ipv4 })
              .where(eq(vm.id, input.id))
              .returning();
            return await respond(updated);
          }
        }
      } catch {
        // If we can't reach Hetzner, return cached data
      }
    }

    return await respond(existingVm);
  });

export async function loadVmForControl(input: { id: string }, organizationId: string) {
  const existingVm = await db.query.vm.findFirst({
    where: and(eq(vm.id, input.id), eq(vm.organizationId, organizationId)),
  });

  if (!existingVm) {
    throw new ORPCError("NOT_FOUND", { message: "VM not found" });
  }

  if (!existingVm.name || !existingVm.saasPrivateKey) {
    throw new ORPCError("PRECONDITION_FAILED", { message: "VM isn’t ready" });
  }

  return existingVm;
}

const startVm = authedProcedure
  .input(vmIdSchema)
  .handler(async ({ input, context }) => {
    assertCanManageAgents(context.session.memberRole);
    const existingVm = await loadVmForControl(input, context.session.organizationId);
    assertNoDoctorRun(existingVm);
    try {
      const result = await agentStartVm(existingVm);
      // OpenClaw runs again: a person's (or the agent's own) stop no longer says anything.
      await clearStopReason(existingVm.id, OPENCLAW_STOPS);
      await emit({
        type: "vm.start",
        organizationId: context.session.organizationId,
        actorUserId: context.session.userId,
        payload: { vmId: input.id, name: existingVm.name },
      });
      return result;
    } catch (error) {
      throw new Error("Failed to start VM", { cause: error });
    }
  });

/** The OpenClaw-only stops a Start or a Restart ends. The kill switch keeps its own until it is released. */
const OPENCLAW_STOPS = ["person", "agent", "admin"] as const;

/**
 * Start, Stop and Restart wait on the agent for a run of OpenClaw doctor to end (it holds OpenClaw's
 * unit for up to 15 minutes), longer than the console waits: refused instead, with the reason.
 */
function assertNoDoctorRun(row: { stopReason: VmStopReason | null }): void {
  if (liveStopReason(row.stopReason)?.kind === "doctor") {
    throw new ORPCError("CONFLICT", { message: "OpenClaw doctor is running on this agent. Try again when it has finished." });
  }
}

const stopVm = authedProcedure
  .input(vmStopSchema)
  .handler(async ({ input, context }) => {
    assertCanManageAgents(context.session.memberRole);
    const existingVm = await loadVmForControl(input, context.session.organizationId);
    assertNoDoctorRun(existingVm);
    try {
      // Noted first, as for a power-off (docs/features/stop-reasons.md); a failed stop puts back what was there.
      await setStopReason(existingVm.id, await reasonFromCall(context, "openclaw", input.note));
      const result = await agentStopVm(existingVm).catch(async (error: unknown) => {
        await db.update(vm).set({ stopReason: existingVm.stopReason }).where(eq(vm.id, existingVm.id));
        throw error;
      });
      await emit({
        type: "vm.stop",
        organizationId: context.session.organizationId,
        actorUserId: context.session.userId,
        payload: { vmId: input.id, name: existingVm.name },
      });
      return result;
    } catch (error) {
      throw new Error("Failed to stop VM", { cause: error });
    }
  });

const restartVm = authedProcedure
  .input(vmIdSchema)
  .handler(async ({ input, context }) => {
    assertCanManageAgents(context.session.memberRole);
    const existingVm = await loadVmForControl(input, context.session.organizationId);
    assertNoDoctorRun(existingVm);
    try {
      const result = await agentRestartVm(existingVm);
      // OpenClaw runs again: a person's (or the agent's own) stop no longer says anything.
      await clearStopReason(existingVm.id, OPENCLAW_STOPS);
      await emit({
        type: "vm.restart",
        organizationId: context.session.organizationId,
        actorUserId: context.session.userId,
        payload: { vmId: input.id, name: existingVm.name },
      });
      return result;
    } catch (error) {
      throw new Error("Failed to restart VM", { cause: error });
    }
  });

/**
 * Hard reboot: reboot the agent's server at Hetzner, for when Restart cannot reach the box.
 * Owners and admins, like Restart. The rules are in `hard-reboot.server.ts`.
 */
const hardRebootVm = authedProcedure
  .input(vmPowerSchema)
  .handler(async ({ input, context }) =>
    runHardRebootAgent(
      context.session.organizationId,
      { userId: context.session.userId, memberRole: context.session.memberRole },
      input.id,
      { confirmUnpaired: input.confirmUnpaired, confirmName: input.confirmName, noProbe: viaTool(context) },
    ),
  );

const getVmStatus = authedProcedure
  .input(vmIdSchema)
  .handler(async ({ input, context }) => {
    const existingVm = await loadVmForControl(input, context.session.organizationId);
    let result;
    try {
      result = await agentGetVmStatus(existingVm);
    } catch (error) {
      throw new Error("Failed to get VM status", { cause: error });
    }
    // The console polls this while an agent's page is open, which is what lets the Software
    // section follow an in-place update instead of waiting for the box's next reboot. The view
    // is returned (not just stored) so the open page can redraw without a reload.
    const stored = await recordVmSoftware(existingVm, result.software);
    const { software: _reported, ...rest } = result;
    return { ...rest, software: softwareView(stored.software, stored.at) };
  });

/**
 * Mint a one-shot link into the customer's agent: an open intent the org's firewall turns into a
 * ticket for an enrolled browser (`open-link.server.ts`; docs/plans/browser-enrollment.md). It is
 * single-use, expires in a minute and travels in the URL fragment, so it never reaches the proxy's
 * logs. An agent or firewall too old for this is refused with "Update …"; there is no other route.
 * See docs/features/agent-access.md.
 *
 * The intent also says whether the holder may change anything on the box (`canWrite`). The
 * firewall carries it into the ticket and the box copies it into the session cookie, and the file
 * explorer's write routes refuse without it — so a member who pairs a browser and POSTs by hand
 * gets the same answer as the hidden buttons.
 */
const openAgent = authedProcedure
  .input(vmIdSchema)
  .handler(async ({ input, context }) => {
    assertCanOpenAgent(context.session.memberRole);
    const existingVm = await loadVmForControl(input, context.session.organizationId);
    return openFor(existingVm, context, "chat", "Failed to create the agent login link");
  });

/**
 * One Open, through the firewall (`open-link.server.ts`). A firewall that is not answering is the person's problem to know about, not a failure to hide.
 */
async function openFor(
  existingVm: Awaited<ReturnType<typeof loadVmForControl>>,
  context: { session: { userId: string; memberRole: string | null }; user: { email?: string | null } },
  next: OpenNext,
  failure: string,
): Promise<{ url: string }> {
  try {
    const { url } = await openLink(existingVm, { userId: context.session.userId, email: context.user.email ?? null, canWrite: canWriteOnBox(context.session.memberRole) }, next);
    return { url };
  } catch (error) {
    // "Update this agent", "Update your firewall", "not answering": the person has to read these.
    if (error instanceof ORPCError) throw error;
    throw new Error(failure, { cause: error });
  }
}

/**
 * The same one-shot link, for the file explorer the box serves at `/__cc/files`
 * (docs/plans/browser-enrollment.md §9). `next: "files"` makes the box skip OpenClaw's pairing and
 * land there; the session it mints is the one Open mints, with the same `canWrite`, because the file
 * routes read that session.
 */
const openAgentFiles = authedProcedure
  .input(vmIdSchema)
  .handler(async ({ input, context }) => {
    assertCanOpenAgent(context.session.memberRole);
    const existingVm = await loadVmForControl(input, context.session.organizationId);
    return openFor(existingVm, context, "files", "Failed to create the agent files link");
  });

/**
 * The same one-shot link, for the agent's log on the box (`/__cc/logs`,
 * docs/plans/browser-enrollment.md §7). The log can carry message text and tool arguments, so a box
 * that serves it itself is read with the browser's session there rather than through this server.
 */
const openAgentLogs = authedProcedure
  .input(vmIdSchema)
  .handler(async ({ input, context }) => {
    assertCanOpenAgent(context.session.memberRole);
    const existingVm = await loadVmForControl(input, context.session.organizationId);
    return openFor(existingVm, context, "logs", "Failed to create the agent logs link");
  });

/**
 * The same one-shot link, for the WhatsApp link QR on the box (`/__cc/whatsapp`,
 * docs/plans/browser-enrollment.md §7). Whoever scans that code links their WhatsApp to the agent,
 * so it is for the roles that may change channels, and the box checks the session's write claim too.
 */
const openAgentWhatsapp = authedProcedure
  .input(vmIdSchema)
  .handler(async ({ input, context }) => {
    if (!hasPermission((context.session.memberRole ?? "") as MemberRole, "manageChannels")) {
      throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can link WhatsApp" });
    }
    const existingVm = await loadVmForControl(input, context.session.organizationId);
    return openFor(existingVm, context, "whatsapp", "Failed to create the WhatsApp link");
  });

/**
 * The same one-shot link, for the agent's live browser. `purpose: "browser-view"` is what keeps
 * the two apart on the box: this token buys a view of the Chrome window and nothing else, never
 * a session that drives OpenClaw. See docs/features/agent-browser.md.
 */
const openAgentBrowser = authedProcedure
  .input(vmIdSchema)
  .handler(async ({ input, context }) => {
    assertCanOpenAgent(context.session.memberRole);
    const existingVm = await loadVmForControl(input, context.session.organizationId);
    const link = await openFor(existingVm, context, "screen", "Failed to create the agent browser link");
    try {
      // Worth recording. A view link is keyboard and mouse on a browser that may be signed in to
      // the organization's accounts, and every role can mint one — so who did, and when, should
      // not be a thing only the box's Caddy log knows.
      await emit({
        type: "vm.browser.open",
        organizationId: context.session.organizationId,
        actorUserId: context.session.userId,
        payload: { vmId: input.id, name: existingVm.name },
      });
      return link;
    } catch (error) {
      throw new Error("Failed to create the agent browser link", { cause: error });
    }
  });

async function loadVmForPower(input: { id: string }, organizationId: string) {
  const existingVm = await db.query.vm.findFirst({
    where: and(eq(vm.id, input.id), eq(vm.organizationId, organizationId)),
  });
  if (!existingVm) {
    throw new ORPCError("NOT_FOUND", { message: "VM not found" });
  }
  const { hetznerServerId } = existingVm;
  if (hetznerServerId == null) {
    throw new ORPCError("PRECONDITION_FAILED", { message: "VM has no Hetzner server" });
  }
  return { existingVm, hetznerServerId };
}

/**
 * Run OpenClaw doctor on an agent (docs/features/agent-doctor.md): owners and admins, like Restart.
 * The status read is for every role: the output is masked on the box.
 */
const openclawDoctor = authedProcedure
  .input(vmIdSchema)
  .handler(async ({ input, context }) => {
    assertCanManageAgents(context.session.memberRole);
    const existingVm = await loadVmForControl(input, context.session.organizationId);
    return startOpenClawDoctor(existingVm, context.session.userId);
  });

const openclawDoctorStatus = authedProcedure
  .input(vmIdSchema)
  .handler(async ({ input, context }) => readOpenClawDoctor(await loadVmForControl(input, context.session.organizationId)));

const pauseVm = authedProcedure
  .input(vmPowerSchema)
  .handler(async ({ input, context }) =>
    runPauseVm(
      context.session.organizationId,
      { userId: context.session.userId, memberRole: context.session.memberRole, stopReason: await reasonFromCall(context, "server", input.note) },
      input,
      { noProbe: viaTool(context) },
    ),
  );

const resumeVm = authedProcedure
  .input(vmIdSchema)
  .handler(async ({ input, context }) => {
    assertCanManageAgents(context.session.memberRole);
    await billing.assertNotStopped(context.session.organizationId);
    const adopted = await db.query.vm.findFirst({ where: and(eq(vm.id, input.id), eq(vm.organizationId, context.session.organizationId), eq(vm.provider, "adopted")), columns: { id: true, organizationId: true, role: true, status: true } });
    if (adopted) {
      // An agent only, and one that is paired and stopped: not the firewall, not one waiting for its code.
      if (adopted.role !== "openclaw" || adopted.status !== "off") throw new ORPCError("PRECONDITION_FAILED", { message: adopted.role === "openclaw" ? "This agent is not stopped." : "Your firewall runs on your own machine: start it there." });
      return runResumeAdopted(adopted, context.session.userId);
    }
    const docker = await db.query.vm.findFirst({ where: and(eq(vm.id, input.id), eq(vm.organizationId, context.session.organizationId), eq(vm.provider, "docker")) });
    if (docker) return runResumeDocker(docker, context.session.userId);
    const { existingVm, hetznerServerId } = await loadVmForPower(input, context.session.organizationId);
    return runResumeVm({ id: existingVm.id, organizationId: existingVm.organizationId, hetznerServerId }, context.session.userId);
  });

export const vmRouter = {
  listVms,
  deletePreview,
  deleteVm,
  getVm,
  startVm,
  stopVm,
  restartVm,
  openclawDoctor,
  openclawDoctorStatus,
  hardRebootVm,
  getVmStatus,
  openAgent,
  openAgentFiles,
  openAgentLogs,
  openAgentWhatsapp,
  openAgentBrowser,
  pauseVm,
  resumeVm,
};
