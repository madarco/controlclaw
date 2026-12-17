import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { and, eq, inArray } from "drizzle-orm";
import { applyEgressLockdown, ensureBrainEgressRules } from "@/app/(vm)/lib/provisioning";
import { emit } from "@/lib/events";
import { queueChannelsPush } from "@/app/(channels)/lib/channels.server";
import { ensureDefaultBinding, queueLlmPush } from "@/app/(llm)/lib/llm.server";
import { queueConnectorPush } from "@/app/(integrations)/lib/connectors.server";
import { queueMcpServerPush } from "@/app/(integrations)/lib/mcp-servers.server";
import { queueDrivePush } from "@/app/(drive)/lib/drive.server";
import { queueGooglePush } from "@/app/(google)/lib/google.server";
import { queueWebSearchPush } from "@/app/(web-search)/lib/web-search.server";
import { recordVmSoftware } from "@/app/(vm)/lib/software.server";
import { reconcileBoxSshState } from "@/app/(ssh)/lib/ssh-access.server";
import { enforceKillOnReady } from "@/app/(kill)/lib/kill-switch.server";
import { queueBrainPush } from "@/app/(brain)/lib/brain-llm.server";
import { queueTeamChatPush } from "@/app/(mitm)/lib/team-chat.server";
import { sendWelcomeWhenAgentReady } from "@/app/(vm)/lib/agent-ready-welcome.server";


/** Shared by the signed ready route and verified completion of a whole pooled pair. */
export async function finishVmReady(vmRow: typeof vm.$inferSelect, body: unknown, opts: { egressLocked?: boolean } = {}) {
  // What the box is running (docs/features/agent-settings.md). Every box reports it here, so a
  // freshly created one has its version before anybody opens its page. A body is optional: boxes
  // built before this reported ready with no body at all, and must keep working.
  const software = (body as { software?: unknown } | null)?.software;
  if (software !== undefined) await recordVmSoftware(vmRow, software);

  // What the box says about its own rescue shell session (docs/features/shell-access.md). A box
  // closes any session it finds at boot, and this is how the console hears about it — otherwise a
  // grant a reboot ended went on being shown as open until its window ran out. Best-effort: the
  // grant is already dead on the box, and this must not fail the ready report.
  try {
    await reconcileBoxSshState(vmRow.id, (body as { ssh?: unknown } | null)?.ssh);
  } catch (error) {
    console.error("shell-access reconcile failed for vm", vmRow.id, error);
  }

  // Only transition to "running" from the bootstrap states. If the VM is
  // already running / off (paused) / stopping / deleting / error, a /ready
  // call is stale or replayed — do NOT force-flip lifecycle or clear
  // errorMessage. The DB vm.status is the authoritative lifecycle source;
  // pauseVm/resumeVm/createVm/ready own the transitions.
  const isBootstrapping = vmRow.status === "creating" || vmRow.status === "initializing";
  if (isBootstrapping) {
    const changed = await db
      .update(vm)
      .set({ status: "running", errorMessage: null })
      .where(and(eq(vm.id, vmRow.id), eq(vm.vmPublicKey, vmRow.vmPublicKey!), inArray(vm.status, ["creating", "initializing"]))).returning({ id: vm.id });
    if (!changed.length) return new Response(null, { status: 409 });
    await emit({
      type: "vm.ready",
      organizationId: vmRow.organizationId,
      payload: { vmId: vmRow.id },
    });
    // A re-provisioned box comes up with a bare OpenClaw config; the org firewall holds the
    // agent's channel tokens and re-applies them. Best-effort, like the lockdown below.
    if (vmRow.role === "openclaw") {
      try {
        await queueChannelsPush(vmRow);
      } catch (error) {
        console.error("channels push could not be queued for vm", vmRow.id, error);
      }
      // Model providers: a new agent gets the org's default; a rebuilt one gets its own back.
      try {
        if (!(await ensureDefaultBinding(vmRow))) await queueLlmPush(vmRow);
      } catch (error) {
        console.error("llm push could not be queued for vm", vmRow.id, error);
      }
      // Web search: the org's search key lives on the firewall, and a box that came up with a
      // bare OpenClaw config has no provider set.
      try {
        await queueWebSearchPush(vmRow);
      } catch (error) {
        console.error("web search push could not be queued for vm", vmRow.id, error);
      }
      // App integrations: the MCP entry and the runtime token live on the firewall, and a
      // re-provisioned box comes up with neither.
      try {
        await queueConnectorPush(vmRow);
      } catch (error) {
        console.error("connector push could not be queued for vm", vmRow.id, error);
      }
      // The organization's MCP servers: the entries are in OpenClaw's config, which a re-provisioned box comes up without.
      try {
        await queueMcpServerPush(vmRow);
      } catch (error) {
        console.error("MCP server push could not be queued for vm", vmRow.id, error);
      }
      // Drive folders: a re-provisioned box comes up with no mounts, and the firewall is the only
      // thing that knows which it should have.
      try {
        await queueDrivePush(vmRow);
      } catch (error) {
        console.error("drive push could not be queued for vm", vmRow.id, error);
      }
      // The org Google account: a re-provisioned box comes up with no `gog.env`, and the firewall is
      // the only thing that knows whether this agent was given the account.
      try {
        await queueGooglePush(vmRow);
      } catch (error) {
        console.error("google push could not be queued for vm", vmRow.id, error);
      }
      // Team chat: connect the new agent now when the org has it on. The firewall's own reconcile
      // would do it within a minute anyway.
      try {
        await queueTeamChatPush(vmRow);
      } catch (error) {
        console.error("team chat push could not be queued for vm", vmRow.id, error);
      }
    }
  }

  // The brain's model key (docs/plans/gbrain.md §6): the included key's placeholder, through the
  // firewall. On every /ready rather than only the first: a brain that restarts or is re-provisioned
  // gets it back at once, and one that already has it changes nothing.
  if (vmRow.role === "gbrain") {
    try {
      await queueBrainPush(vmRow);
    } catch (error) {
      console.error("brain key push could not be queued for vm", vmRow.id, error);
    }
    // Hosts added to the brain's allow-list after this brain was created (its certificate's).
    await ensureBrainEgressRules(vmRow).catch((error) => console.error("brain egress rules could not be brought up to date", vmRow.id, error));
  }

  // Confine a secured OpenClaw box's egress to the org mitm box once it has bootstrapped
  // (ansible-pull reached GitHub/apt with open egress). Run on EVERY /ready, not just the
  // bootstrap transition: applyEgressLockdown is idempotent (it checks the live firewall set)
  // and self-gating, so a transient failure here is retried on the next /ready report rather
  // than leaving the box on the default allow-all firewall indefinitely. Best-effort: a
  // firewall error must not fail the box's ready report.
  try {
    // A brain is locked only once it says its redirect is on (see applyEgressLockdown).
    if (!opts.egressLocked) await applyEgressLockdown(vmRow, { egressReady: (body as { egress?: unknown } | null)?.egress === true });
  } catch (error) {
    console.error("egress lockdown failed for vm", vmRow.id, error);
  }
  // A box in Docker (docs/plans/docker-provider.md §3.3): its first boot had `outside` for GitHub and
  // apt; from its first /ready on, the firewall is its only way out. Idempotent, like the above; a
  // self-hosted console's only (the cloud has no `docker` rows).
  // Fails closed: an agent whose lock did not take is stopped and marked, never left running with a
  // way out around the firewall.
  if (vmRow.provider === "docker") {
    const { lockDockerEgress, failClosedDockerEgress, noteEgressNotLocked } = await import("./docker/docker-provision.server");
    try {
      await lockDockerEgress(vmRow);
    } catch (error) {
      console.error("docker egress lock failed for vm", vmRow.id, error);
      // The lock failed on a box that just reported ready: stopped. When the stop does not take
      // either, the row says so at once (the Problem and the panel's line), and the sweep retries.
      // Not awaited: the box's /ready gets its answer without one more Docker call's timeout.
      if (!(await failClosedDockerEgress(vmRow))) void noteEgressNotLocked(vmRow).catch((e) => console.error("docker egress: could not record the pending lock", vmRow.id, e));
    }
  }

  // A box under an emergency stop that has just come back up (docs/features/kill-switch.md). Its
  // egress was already dead before this ran — the proxy reads the lockdown out of the firewall's
  // own store — but systemd will have started OpenClaw, and `/ready` is the first thing the box
  // does, so this is the fastest way to stop it again. The firewall's own minute-by-minute
  // reconcile is the one that does not depend on the control plane; this is only the quick path.
  try {
    await enforceKillOnReady(vmRow);
  } catch (error) {
    console.error("kill-switch re-apply failed for vm", vmRow.id, error);
  }

  // Remote access with Tailscale (a self-hosted console): a new agent in Docker joins the tailnet.
  // Never throws, and does nothing in the cloud (no console_tailnet row, never self-hosted).
  if (isBootstrapping && vmRow.role === "openclaw" && vmRow.dockerHostId) {
    // Not awaited: it asks Tailscale for a key, and the box's /ready must not wait on that.
    void import("@/app/(tailscale)/lib/remote-access.server").then((m) => m.joinNewAgentTailnet(vmRow.organizationId, vmRow.id));
  }

  // The welcome email, when this agent just became running and is the one onboarding created.
  // Last, so a slow send never holds up the lockdown above. Once per organization; never throws.
  if (isBootstrapping && vmRow.role === "openclaw") await sendWelcomeWhenAgentReady(vmRow.organizationId, vmRow.id);

  return Response.json({ ok: true });
}
