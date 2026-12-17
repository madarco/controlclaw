import "server-only";
import { nobodyGetsCodes } from "@/app/(mitm)/lib/no-recipients";
import { ORPCError } from "@orpc/server";
import { findOrgMitmBox, listOpenCommands, queueFirewallCommand } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_REACHABLE_MS } from "@/app/(mitm)/lib/firewall.schema";
import type { ApplyCodeHow } from "./template-run.schema";
import type { AutoApproveRule } from "@controlclaw/console-ui/lib/auto-approve-schema";

/**
 * The firewall's side of a confirmation code for applying something to agents that already run
 * (docs/features/agent-templates.md, "The confirmation code"; rust/bins/mitm-agent/src/core/apply.rs).
 *
 * This file only sends the three commands. It says which agents, by id, and for each the id of the
 * preview that agent made, and nothing else: where an agent is and what it is called come from the
 * firewall's own record of its agents, and what will be applied from the agents themselves, which
 * the firewall asks. The code message is written there from those answers. One code covers every agent in the list, which
 * must all hold the same files.
 *
 * Who keeps track of the change is the caller's business: for a template that is
 * `template-code.server.ts`, which keeps it with the agent.
 */

/** As the firewall has it (`APPLY_MAX_AGENTS`). */
export const APPLY_CODE_MAX_AGENTS = 20;

export type ApplyCodeAgent = {
  vmId: string;
  /** The id of the preview this agent made. */
  ref: string;
  /**
   * The template's Auto approve Allow rules for this agent, where the firewall keeps the rules: the
   * firewall lists them in the code's message and adds them once the code is right.
   */
  autoApprove?: AutoApproveRule[];
};

/** The organization's firewall, when it can take the code now. Throws what the person is told otherwise. */
export async function applyCodeFirewall(organizationId: string, now = new Date()) {
  const box = await findOrgMitmBox(organizationId);
  if (!box || box.status !== "running") throw new ORPCError("BAD_REQUEST", { message: "Your firewall isn’t running. Applying goes through it, so it can ask you to confirm." });
  if (!box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) throw new ORPCError("BAD_REQUEST", { message: "Your firewall isn’t answering, so it can’t ask you to confirm. Check it on the Firewall page." });
  // The agent asks for the firewall's ticket whatever the console does: an apply sent past a
  // firewall that cannot give one would only be refused by the agent.
  if (box.updateState?.applyCode !== true) throw new ORPCError("BAD_REQUEST", { message: "Update your firewall first, on the Firewall page: this agent asks for a confirmation code, and your firewall's software cannot send one yet." });
  return box;
}

/**
 * What an apply through the firewall will do about the code, for the sentence shown before Apply.
 * Read from what the firewall last reported (`vm.codeRecipients` is a mirror of its own list): the
 * firewall decides again when the proposal reaches it. A firewall that never reported who it can
 * send to reads as "a code is sent", the strict answer.
 */
export async function applyCodeHow(organizationId: string, now = new Date()): Promise<ApplyCodeHow> {
  const box = await findOrgMitmBox(organizationId);
  if (!box || box.status !== "running" || !box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) return "firewall-off";
  if (box.updateState?.applyCode !== true) return "firewall-old";
  return nobodyGetsCodes(box) ? "nobody" : "code";
}

/** Asks the firewall to send a code for these agents. The answer comes back as a result of `apply.propose`. */
export async function proposeApplyCode(input: { organizationId: string; userId: string; changeId: string; agents: ApplyCodeAgent[]; now?: Date }): Promise<void> {
  if (!input.agents.length || input.agents.length > APPLY_CODE_MAX_AGENTS) throw new ORPCError("BAD_REQUEST", { message: `One code covers at most ${APPLY_CODE_MAX_AGENTS} agents.` });
  const now = input.now ?? new Date();
  const box = await applyCodeFirewall(input.organizationId, now);
  await queueFirewallCommand({
    organizationId: input.organizationId,
    mitmVmId: box.id,
    action: "apply.propose",
    payload: { changeId: input.changeId, agents: input.agents.map((a) => ({ vmId: a.vmId, ref: a.ref, ...(a.autoApprove?.length ? { autoApprove: a.autoApprove } : {}) })) },
    requestedByUserId: input.userId,
    now,
  });
}

/** Sends the code a person typed. `vmId` is for this side's bookkeeping; the firewall goes by the change. */
export async function confirmApplyCode(input: { organizationId: string; userId: string; changeId: string; vmId: string; code: string; now?: Date }): Promise<void> {
  const now = input.now ?? new Date();
  const box = await applyCodeFirewall(input.organizationId, now);
  // The firewall checks the code; a second confirm would only use up a try.
  const open = await listOpenCommands(box.id, now);
  if (open.some((c) => c.action === "apply.confirm" && c.payload.changeId === input.changeId)) throw new ORPCError("CONFLICT", { message: "Your code is already being checked. Give it a moment." });
  await queueFirewallCommand({ organizationId: input.organizationId, mitmVmId: box.id, action: "apply.confirm", payload: { changeId: input.changeId, vmId: input.vmId }, secret: { code: input.code }, requestedByUserId: input.userId, now });
}

/** Has the firewall drop a code that is no longer wanted. Best effort: this side has dropped it already. */
export async function forgetApplyCode(organizationId: string, vmId: string, code: { id: string; status: string }, userId: string | null): Promise<void> {
  if (code.status === "failed") return;
  const box = await findOrgMitmBox(organizationId).catch(() => null);
  if (!box) return;
  await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "apply.cancel", payload: { changeId: code.id, vmId }, requestedByUserId: userId }).catch(() => undefined);
}
